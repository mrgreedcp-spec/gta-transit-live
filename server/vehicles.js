// /api/vehicles 的回答。同一份实时数据 15 秒内不变，所以每个机构的车辆只整理、压缩一次，所有用户共用。
import zlib from 'node:zlib';
import { getFeed, vehiclesOf, tripDelays } from './realtime.js';
import { store } from './static.js';
import { goKey, goGet, goVehicles } from './go.js';

const MAX_AGE_MS = 15000;
const parts = new Map(); // 机构 id -> { deps, at, list, ready, raw, z }，每个机构只留最新一份

// deps：算出这一份用到的全部数据（实时、延误、时刻表）。它们刷新时都换成新对象，比较引用就知道变没变。
// 源断了 deps 不变，也最多用 15 秒，避免以后按时间过滤车辆时留下过期的车。
async function partOf(id, deps, build) {
  let p = parts.get(id);
  if (!p || Date.now() - p.at >= MAX_AGE_MS || p.deps.some((d, i) => d !== deps[i])) {
    const x = p = { deps, at: Date.now(), list: [] };
    x.ready = (async () => { x.list = await build(); })(); // 同时到的请求等同一次计算
    parts.set(id, x);
  }
  await p.ready;
  return p;
}

async function agencyPart(a) {
  const st = store[a.id];
  if (a.goApi) {
    if (!goKey()) return { list: [] };
    const got = [];
    for (const kind of ['Trains', 'Buses']) got.push(await goGet(`ServiceataGlance/${kind}/All`).catch(() => null));
    try { return await partOf(a.id, [...got, st], () => goVehicles(st)); } catch { return { list: [] }; }
  }
  // 延误来自 TripUpdates，最多等 1.5 秒，拿不到就显示灰色
  const [s, tu] = await Promise.all([getFeed(a, 'vehicles'), a.tripUpdatesUrl ? getFeed(a, 'tripUpdates', 1500) : null]);
  const delays = tripDelays(tu);
  return partOf(a.id, [s.feed, delays, st], () => vehiclesOf(a, s, st, delays));
}

const rawOf = p => p.raw ??= Buffer.from(JSON.stringify(p.list)).subarray(1, -1); // 去掉方括号，方便拼接
// Z_FULL_FLUSH：压缩结果停在整字节处、不引用前文，几段可以直接接成一个普通 gzip 流
const zOf = p => p.z ??= zlib.deflateRawSync(rawOf(p), { finishFlush: zlib.constants.Z_FULL_FLUSH });
// 不压缩的 deflate 块，放每次都变的开头和逗号、结尾
function plain(text, last = 0) {
  const raw = Buffer.from(text), head = Buffer.from([last, 0, 0, 0, 0]);
  head.writeUInt16LE(raw.length, 1); head.writeUInt16LE(raw.length ^ 0xffff, 3);
  return { raw, z: Buffer.concat([head, raw]) };
}
const COMMA = plain(','), END = plain(']}', 1), GZIP_HEAD = Buffer.from([31, 139, 8, 0, 0, 0, 0, 0, 0, 255]);

// 返回 { headers, body }。JSON 和逐次生成时逐字节相同；now 每次都是当前时间
export async function vehiclesAnswer(agencies, bboxStr, gzip) {
  let list = await Promise.all(agencies.map(agencyPart));
  const b = (bboxStr || '').split(',').map(Number);
  if (b.length === 4 && b.every(Number.isFinite)) {
    const [w, so, e, n] = b, dx = (e - w) * 0.2, dy = (n - so) * 0.2;
    list = [{ list: list.flatMap(p => p.list).filter(v => v.lon >= w - dx && v.lon <= e + dx && v.lat >= so - dy && v.lat <= n + dy) }];
  }
  const seq = [plain(`{"now":${Math.floor(Date.now() / 1000)},"vehicles":[`)];
  for (const p of list) if (p.list.length) { if (seq.length > 1) seq.push(COMMA); seq.push(p); }
  seq.push(END);
  const raws = seq.map(rawOf), size = raws.reduce((n, r) => n + r.length, 0);
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  let body;
  if (gzip && size > 1024) {
    const tail = Buffer.alloc(8);
    tail.writeUInt32LE(raws.reduce((crc, r) => zlib.crc32(r, crc), 0), 0); tail.writeUInt32LE(size, 4);
    body = Buffer.concat([GZIP_HEAD, ...seq.map(zOf), tail]);
    headers['content-encoding'] = 'gzip'; headers.vary = 'accept-encoding';
  } else body = Buffer.concat(raws);
  headers['content-length'] = body.length;
  return { headers, body };
}
