// ブラウザ → この Worker → パスで振り分け（deploy-cloudflare.md 3 章）
//   /api/*   → コンテナ（FastAPI）。/api を剥がして渡す。重い探索は端末ごと・IP ごとに回数制限
//   /tiles/* → R2 の PMTiles。Range をそのまま R2 に渡して 206 で返す
//   それ以外 → Static Assets（wrangler.jsonc の run_worker_first に無いパスはここに来ない）
import { Container, getContainer } from "@cloudflare/containers";

export class RouteContainer extends Container<Env> {
  defaultPort = 8000;
  // グラフはイメージに焼いてあり、外に取りに行くものはない
  enableInternet = false;

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    // 最後のリクエストからこの時間で寝る。寝ている間は課金されず、次のリクエストで起きる（約 20 秒）。
    // 発表の日だけ延ばせるよう wrangler.jsonc の vars で変える（issue #27）。
    // クラスフィールドに書くと super() の後で上書きされるので、options で渡す
    super(ctx, env, { sleepAfter: env.SLEEP_AFTER || "10m" });
    this.idleMs = parseDuration(env.SLEEP_AFTER || "10m");
  }

  // 寝るときの見張り（2026-11-28）。ライブラリは処理中のリクエストを数え、0 でないと寝かせない。
  // 起こしている途中でブラウザが打ち切ったリクエストが「処理中」のまま残り、最後のリクエストから
  // 18 時間以上起き続けた。最後のリクエストから sleepAfter たったら、数に関係なくここで止める
  private idleMs: number;
  private lastRequestAt = 0;
  private idleCheckPending = false;

  override async fetch(request: Request): Promise<Response> {
    this.lastRequestAt = Date.now();
    if (!this.idleCheckPending) {
      this.idleCheckPending = true;
      await this.schedule(Math.ceil(this.idleMs / 1000) + 60, "checkIdle");
    }
    return super.fetch(request);
  }

  async checkIdle(): Promise<void> {
    const idle = Date.now() - this.lastRequestAt;
    if (idle < this.idleMs) {
      await this.schedule(Math.ceil((this.idleMs - idle) / 1000) + 60, "checkIdle");
      return;
    }
    this.idleCheckPending = false;
    console.log(`idle ${Math.round(idle / 1000)}s, stopping container`);
    await this.stop();
  }
}

// "30s" / "10m" / "6h" をミリ秒に。読めなければ 10 分
function parseDuration(s: string): number {
  const m = /^(\d+)\s*([smh])$/.exec(s.trim());
  if (!m) return 10 * 60 * 1000;
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"];
}

interface Env {
  ROUTE_CONTAINER: DurableObjectNamespace<RouteContainer>;
  TILES: R2Bucket;
  ASSETS: Fetcher;
  API_LIMITER: RateLimit;
  IP_LIMITER: RateLimit;
  CONTAINER_COUNT: string;
  SLEEP_AFTER: string;
}

// 公開するのは探索系だけ。/bookmarks /bench はコンテナ側でも登録されない（DATABASE_URL なし）
const API_PATHS = new Set(["/health", "/reachability", "/route"]);
const LIMITED = new Set(["/reachability", "/route"]);
// 画面がブラウザごとに作るランダム ID（web/src/lib/api.ts の clientId）。会場の Wi-Fi のように大勢が 1 つの IP を
// 共有しても、端末ごとに数えられるようにする（issue #25）。形の合わないものは「ID なし」として同じ枠で数える
const CLIENT_ID = /^[A-Za-z0-9-]{8,64}$/;
// 画面が読むパス → 共有バケット shi-works のキー。第 1 階層はアクセス方法（pmtiles/）、第 2 階層はプロジェクト名
// （xserver-cleanup の R2-STRUCTURE.md §4）。ファイル名の版（N13-24）はグラフ parquet と揃え、
// 同じデータでタイルの作り方だけ変えたら _v2, _v3 … を付ける（_v2: z5-8 を高速・国道だけにした・issue #17）。
// データを更新するときは新しい版を別キーで置き、ここを書き換えてイメージと同時にデプロイする（README「データの更新」）
// 歩行者（北海道の全道路・issue #55）は link_id が車とは別なので、別のファイル・別のキー
const TILE_KEYS: Record<string, string> = {
  "/tiles/roads_nationwide.pmtiles": "pmtiles/ksj-route-search/roads_nationwide_N13-24_v2.pmtiles",
  "/tiles/roads_hokkaido_walk.pmtiles": "pmtiles/ksj-route-search/roads_hokkaido_walk_N13-24.pmtiles",
};

const json = (status: number, detail: string, headers: HeadersInit = {}) =>
  Response.json({ detail }, { status, headers });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return api(request, url, env);
    const tileKey = TILE_KEYS[url.pathname];
    if (tileKey) return tiles(request, env, ctx, tileKey);
    if (url.pathname.startsWith("/tiles/")) return new Response("Not found", { status: 404 });
    return env.ASSETS.fetch(request);
  },
};

async function api(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json(405, "GET のみ受け付けます", { Allow: "GET, HEAD" });
  }
  const path = url.pathname.slice("/api".length);
  if (!API_PATHS.has(path)) return json(404, "Not Found");
  if (LIMITED.has(path)) {
    // 端末ごと（IP＋ID）の枠で連打を止め、ID を毎回変えて投げる相手は IP 全体の枠で止める
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const id = request.headers.get("X-Client-Id") ?? "";
    const client = `${ip}|${CLIENT_ID.test(id) ? id : "-"}`;
    if (!(await env.API_LIMITER.limit({ key: client })).success || !(await env.IP_LIMITER.limit({ key: ip })).success) {
      return json(429, "リクエストが多すぎます。10 秒ほど待ってからもう一度お試しください", { "Retry-After": "10" });
    }
  }
  url.pathname = path;
  // /health?instance=k は k 台目に直接聞く（発表前に全台を起こす・確かめる。README「当日の構成」）。
  // それ以外は台数の中からランダムに選ぶ。探索はどの台でも同じ結果になる（グラフは各台のメモリに同じものがある）
  const count = containerCount(env);
  let i = Math.floor(Math.random() * count);
  if (path === "/health" && url.searchParams.has("instance")) {
    i = Number(url.searchParams.get("instance"));
    if (!Number.isInteger(i) || i < 0 || i >= count) return json(400, `instance は 0〜${count - 1} で指定してください`);
    url.searchParams.delete("instance");
  }
  const res = await instance(env, i).fetch(new Request(url, request));
  // どの台が返したかを見えるようにする（振り分けの確認用）
  const out = new Response(res.body, res);
  out.headers.set("X-Container-Instance", String(i));
  return out;
}

// 台数は vars の CONTAINER_COUNT（issue #26）。wrangler.jsonc の max_instances 以下にすること。
// 超えた分の台は起動できず、そこに振られたリクエストは失敗する
function containerCount(env: Env): number {
  const n = Number(env.CONTAINER_COUNT);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

// 0 台目は 1 台運用のときからの名前 "main" のまま（台数を戻したときに同じインスタンスを使い続ける）
function instance(env: Env, i: number) {
  return getContainer(env.ROUTE_CONTAINER, i === 0 ? "main" : `main-${i}`);
}

// R2 から毎回読むと Range 1 回に約 0.2 秒掛かり、地図 1 画面で数十回読むので描画が遅い（issue #4）。
// 読んだ範囲をこのデータセンターの Cache API に置き、2 回目以降はそこから返す。Cache API は無料。
// cache.put は 206 を受け付けないので「URL＋範囲」をキーに 200 で保存し、返すときに 206 に戻す。
// キーに R2 のキー（版入り）を含めるので、データ更新でキーを変えれば古いキャッシュは読まれない
const TILE_CACHE_SECONDS = 86400;
// PMTiles のクライアントが読むのはディレクトリ（16 KB 程度）とタイル（上限 1.5 MB）。これより大きい範囲は置かない
const TILE_CACHE_MAX_BYTES = 4 * 1024 * 1024;

async function tiles(request: Request, env: Env, ctx: ExecutionContext, key: string): Promise<Response> {
  const m = request.method === "GET" ? /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("Range") ?? "") : null;
  if (m && !request.headers.has("If-None-Match")) {
    const start = Number(m[1]), end = Number(m[2]);
    if (end >= start && end - start + 1 <= TILE_CACHE_MAX_BYTES) {
      return cachedRange(request, env, ctx, key, start, end);
    }
  }
  return tilesFromR2(request, env, key);
}

async function cachedRange(request: Request, env: Env, ctx: ExecutionContext, tileKey: string, start: number, end: number): Promise<Response> {
  const keyUrl = new URL(request.url);
  keyUrl.pathname = `/__tile-cache/${tileKey}`;
  keyUrl.search = `?r=${start}-${end}`;
  const key = new Request(keyUrl.toString());
  const cache = caches.default;

  const hit = await cache.match(key);
  if (hit) {
    const etag = hit.headers.get("ETag");
    const ifMatch = request.headers.get("If-Match");
    if (ifMatch && etag && ifMatch !== etag) return new Response(null, { status: 412 });
    return rangeResponse(hit.body, hit.headers, "HIT");
  }

  const obj = await env.TILES.get(tileKey, { range: { offset: start, length: end - start + 1 }, onlyIf: request.headers });
  if (!obj) return new Response("Not found", { status: 404 });
  const headers = tileHeaders(obj);
  if (!("body" in obj)) return new Response(null, { status: 412, headers });
  const last = Math.min(end, obj.size - 1);
  headers.set("Content-Range", `bytes ${start}-${last}/${obj.size}`);
  const buf = await obj.arrayBuffer();

  const stored = new Headers(headers);
  stored.set("Cache-Control", `public, max-age=${TILE_CACHE_SECONDS}`);
  ctx.waitUntil(cache.put(key, new Response(buf, { status: 200, headers: stored })));
  return rangeResponse(buf, headers, "MISS");
}

function rangeResponse(body: BodyInit | null, src: Headers, cacheStatus: "HIT" | "MISS"): Response {
  const headers = new Headers(src);
  // ブラウザ向けは R2 のオブジェクトと同じ 1 時間（キャッシュに置く側の 1 日とは別）
  headers.set("Cache-Control", "public, max-age=3600");
  headers.set("X-Tile-Cache", cacheStatus);
  headers.delete("Content-Length");
  return new Response(body, { status: 206, headers });
}

async function tilesFromR2(request: Request, env: Env, tileKey: string): Promise<Response> {
  if (request.method === "HEAD") {
    const head = await env.TILES.head(tileKey);
    if (!head) return new Response("Not found", { status: 404 });
    const headers = tileHeaders(head);
    headers.set("Content-Length", String(head.size));
    return new Response(null, { headers });
  }
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });

  const obj = await env.TILES.get(tileKey, { range: request.headers, onlyIf: request.headers });
  if (!obj) return new Response("Not found", { status: 404 });
  const headers = tileHeaders(obj);
  // 条件付きリクエストが外れると body の無い R2Object が返る
  if (!("body" in obj)) {
    return new Response(null, { status: request.headers.has("If-None-Match") ? 304 : 412, headers });
  }
  const r = obj.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (!request.headers.has("Range") || !r) {
    return new Response(obj.body, { headers });
  }
  const start = r.suffix !== undefined ? obj.size - r.suffix : (r.offset ?? 0);
  const length = r.suffix !== undefined ? r.suffix : (r.length ?? obj.size - start);
  headers.set("Content-Range", `bytes ${start}-${start + length - 1}/${obj.size}`);
  headers.set("Content-Length", String(length));
  return new Response(obj.body, { status: 206, headers });
}

function tileHeaders(obj: R2Object): Headers {
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("ETag", obj.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Type", "application/octet-stream");
  // shi-works バケットの規約（R2-STRUCTURE.md §6.6）に合わせる。版を変えると ETag が変わる
  headers.set("Cache-Control", "public, max-age=3600");
  return headers;
}
