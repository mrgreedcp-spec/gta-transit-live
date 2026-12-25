// 省着读 TripUpdates：下载时把每条到站预测检查一遍，只记位置，用到哪条才解码哪条（一次刷新只用得上不到一成）。
// 字段的含义和合并规则都由官方解码器决定，这里只负责“找到在哪几个字节”。
import { createRequire } from 'node:module';
import GtfsRt from 'gtfs-realtime-bindings';

const { FeedMessage, FeedEntity, TripUpdate } = GtfsRt.transit_realtime;
const { StopTimeUpdate } = TripUpdate;
// 用官方库自带的那份 protobufjs，不另加依赖
const { Reader } = createRequire(import.meta.resolve('gtfs-realtime-bindings'))('protobufjs/minimal');

const BUCKETS = 1 << 14;
const bucketOf = id => { let h = 0; for (const c of id) h = h * 31 + c | 0; return h & BUCKETS - 1; };

// 走完 len 字节：遇到第 field 号子消息就调 part()（由它读掉），其余字节原样返回
function split(r, len, field, part) {
  const want = field << 3 | 2, end = r.pos + len, rest = [];
  let from = r.pos;
  while (r.pos < end) {
    const start = r.pos, tag = r.tag();
    if (tag !== want) { r.skipType(tag & 7, 0, tag >>> 3); continue; }
    if (start > from) rest.push(r.buf.subarray(from, start));
    part();
    from = r.pos;
  }
  if (r.pos > from) rest.push(r.buf.subarray(from, r.pos));
  return rest.length === 1 ? rest[0] : Buffer.concat(rest);
}

// 超过 10 字节的 varint 是坏数据：返回 NaN，后面的比较全部不成立
function skipVarint(b, p) {
  for (let i = 0; i < 10; i++) if (b[p++] < 128) return p;
  return NaN;
}

// 一条预测只含常见字段且字节完好时，返回站号的桶号（没有站号的放进查不到的 BUCKETS 号桶）；否则返回 -1
function plainStop(b, p, end) {
  let h = BUCKETS;
  while (p < end) {
    const tag = b[p++];
    if (tag === 8 || tag === 40) { p = skipVarint(b, p); continue; }       // stop_sequence、schedule_relationship
    if (tag !== 18 && tag !== 26 && tag !== 34 || b[p] > 127) return -1;
    const e = p + 1 + b[p++];
    if (tag === 34) {                                                      // stop_id
      for (h = 0; p < e; p++) { if (b[p] > 127) return -1; h = h * 31 + b[p] | 0; }
      h &= BUCKETS - 1;
    } else while (p < e) {                                                 // arrival、departure：1–4 号字段都是 varint
      if (b[p] !== 8 && b[p] !== 16 && b[p] !== 24 && b[p] !== 32) return -1;
      p = skipVarint(b, p + 1);
    }
    if (p !== e) return -1;
  }
  return p === end ? h : -1;
}

// 检查 r 处的一条预测并跳过，返回站号的桶号。少见的写法交给官方解码器，坏数据由它抛错。
function checkStop(r) {
  const at = r.pos, end = r.uint32() + r.pos;
  const h = end <= r.len ? plainStop(r.buf, r.pos, end) : -1;
  if (h >= 0) { r.pos = end; return h; }
  r.pos = at;
  return bucketOf(Buffer.from(StopTimeUpdate.decode(r, r.uint32()).stopId));
}

// 与官方 TripUpdate 同形，但 stopTimeUpdate 每次读取时才解码
class LeanTrip {
  #stop; #from; #to;
  constructor({ stopTimeUpdate, ...own }, stop, from, to) { Object.assign(this, own); this.#stop = stop; this.#from = from; this.#to = to; }
  *stops() { for (let k = this.#from; k < this.#to; k++) yield this.#stop(k); }
  get stopTimeUpdate() { return [...this.stops()]; }
}

// 返回与 FeedMessage.decode(buf) 同形的对象；数据不完整或损坏时同样抛错
export function decodeTripFeed(buf) {
  const r = Reader.create(buf), entity = [];
  const at = [], buckets = [], owner = [];                                 // 每条预测：位置、站号的桶号、属于第几个 entity
  const stop = k => { r.pos = at[k]; return StopTimeUpdate.decode(r, r.uint32()); };
  const rest = split(r, buf.length, 2, () => {
    const from = at.length;
    let trip = null, own = null;
    const e = split(r, r.uint32(), 3, () => {
      const more = split(r, r.uint32(), 2, () => { at.push(r.pos); buckets.push(checkStop(r)); owner.push(entity.length); });
      own = own ? Buffer.concat([own, more]) : more;                       // 同一字段拆成几段时，接起来就是合并
      trip = new LeanTrip(TripUpdate.decode(own), stop, from, at.length);
    });
    entity.push(Object.assign(FeedEntity.decode(e), trip && { tripUpdate: trip }));
  });
  return Object.assign(FeedMessage.decode(rest), { entity, stop, buckets, owner });
}

// 返回 stopId → [[TripUpdate, StopTimeUpdate]]（按 feed 里的顺序）
export function indexStops({ entity, stop, buckets, owner }) {
  const head = new Int32Array(BUCKETS + 1).fill(-1), next = new Int32Array(buckets.length);
  for (let k = next.length - 1; k >= 0; k--) { next[k] = head[buckets[k]]; head[buckets[k]] = k; }
  return stopId => {
    const out = [];
    if (!stopId) return out;
    for (let k = head[bucketOf(Buffer.from(String(stopId)))]; k >= 0; k = next[k]) {
      const u = stop(k);
      if (u.stopId === stopId) out.push([entity[owner[k]].tripUpdate, u]);
    }
    return out;
  };
}
