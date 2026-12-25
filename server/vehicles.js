// /api/vehicles 的回答。同一份实时数据 15 秒内不变，所以每个机构的车辆只整理、压缩一次，所有用户共用。
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { getFeed, vehiclesOf, tripDelays } from './realtime.js';
import { store } from './static.js';
import { goKey, goGet, goVehicles } from './go.js';
import { packVehicles } from './vehicles-delta.js';

const MAX_AGE_MS = 15000;
const parts = new Map(); // 机构 id -> { deps, at, list, ready, raw, z, ver }，每个机构只留最新一份
// 增量用的旧版本：版本号 -> { id: 机构, n, list }，所有用户共用。每个机构留 5 版（约 75 秒，够漏掉两轮刷新），更旧的发完整一份。
// 只放 list：带上 deps 会把整份旧的实时数据也留在内存里
const KEEP = 5, BOOT = crypto.randomBytes(6).toString('hex'), versions = new Map();
let seq = 0;
function remember(id, list) {
  const v = { id, n: ++seq, list }, mine = [...versions.values()].filter(x => x.id === id);
  versions.set(v.n, v);
  if (mine.length >= KEEP) versions.delete(mine[0].n);
  return v;
}

// deps：算出这一份用到的全部数据（实时、延误、时刻表）。它们刷新时都换成新对象，比较引用就知道变没变。
// 源断了 deps 不变，也最多用 15 秒，避免以后按时间过滤车辆时留下过期的车。
async function partOf(id, deps, build) {
  let p = parts.get(id);
  if (!p || Date.now() - p.at >= MAX_AGE_MS || p.deps.some((d, i) => d !== deps[i])) {
    const x = p = { deps, at: Date.now(), list: [] };
    x.ready = (async () => { x.list = await build(); x.ver = remember(id, x.list); })(); // 同时到的请求等同一次计算
    parts.set(id, x);
  }
  await p.ready;
  return p;
}

async function agencyPart(a) {
  const st = store[a.id];
  if (a.goApi) {
    if (!goKey()) return { list: [] };
    const got = await Promise.all(['Trains', 'Buses'].map(kind => goGet(`ServiceataGlance/${kind}/All`).catch(() => null)));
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

function boxOf(str) { // 视野四边各放宽 20%；不合法就当没有，返回全部
  const b = (str || '').split(',').map(Number);
  return b.length === 4 && b.every(Number.isFinite) ? b : null;
}
function inBox(list, b) {
  if (!b) return list;
  const [w, so, e, n] = b, dx = (e - w) * 0.2, dy = (n - so) * 0.2;
  return list.filter(v => v.lon >= w - dx && v.lon <= e + dx && v.lat >= so - dy && v.lat <= n + dy);
}

// 返回 { headers, body }。JSON 和逐次生成时逐字节相同；now 每次都是当前时间
// since 是 null：完整回答（旧前端、其他调用方）。否则是客户端手上那份的编号（没有就是空串），回答只含差别
export async function vehiclesAnswer(agencies, bboxStr, gzip, since = null) {
  const list = await Promise.all(agencies.map(agencyPart)), box = boxOf(bboxStr), now = Math.floor(Date.now() / 1000);
  if (since != null) return deltaAnswer(agencies, list, box, now, gzip, since);
  return pack(`{"now":${now},"vehicles":[`, box ? [{ list: inBox(list.flatMap(p => p.list), box) }] : list, gzip);
}

// 编号 = 本次启动_各机构版本号_视野。编号就说明了客户端手上有什么，服务器不用按用户记东西；视野变了也能算差别。
// 认不出的版本（重启过、太旧）当作客户端什么都没有：那个机构整份重发，自然就是完整回答
function deltaAnswer(agencies, list, box, now, gzip, since) {
  const [boot, ns = '', oldBox] = since.split('_'), had = new Map(), from = boxOf(oldBox), out = new Map();
  if (boot === BOOT && (from || !oldBox)) for (const n of ns.split('.')) { const v = versions.get(+n); if (v) had.set(v.id, v); }
  agencies.forEach(({ id }, i) => {
    const p = list[i], old = had.get(id), make = () => ({ list: [packVehicles(id, old ? inBox(old.list, from) : [], inBox(p.list, box))] });
    if (box || from || !p.ver) return out.set(id, make());
    p.delta ??= new Map(); // 看全区的用户最多，同样的「旧版本 -> 新版本」只算、只压缩一次
    if (!p.delta.has(old?.n)) p.delta.set(old?.n, make());
    out.set(id, p.delta.get(old?.n));
  });
  const all = [...out.values()], id = [BOOT, list.map(p => p.ver?.n || 0).join('.'), box || ''].join('_');
  return pack(`{"now":${now},"id":"${id}","parts":[`, box || from ? [{ list: all.flatMap(p => p.list) }] : all, gzip);
}

function pack(head, list, gzip) {
  const seq = [plain(head)];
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
