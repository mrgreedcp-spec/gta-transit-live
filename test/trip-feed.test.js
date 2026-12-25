// 省着读 TripUpdates：结果必须与“官方解码器全部解开再算”一样，但只解码用得到的预测。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import GtfsRt from 'gtfs-realtime-bindings';

process.env.GO_API_KEY = 'test';   // 必须在载入 go.js 之前设好，否则会去读钥匙串
const { FeedMessage, TripUpdate } = GtfsRt.transit_realtime;
const { decodeTripFeed, indexStops } = await import('../server/trip-feed.js');
const { getFeed, feedStatus, tripDelays, arrivalsAt, tripUpdateOf, tripStops } = await import('../server/realtime.js');

const NOW = 1.8e9, HEADER = { gtfsRealtimeVersion: '2.0', timestamp: NOW };
let body, uid = 0;
globalThis.fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => Uint8Array.from(body).buffer });
Date.now = () => NOW * 1000;
const agency = () => ({ id: 'x' + uid++, enabled: true, vehiclesUrl: 'http://x/v', tripUpdatesUrl: 'http://x/t' });
const load = (buf, a = agency()) => { body = buf; return getFeed(a, 'tripUpdates'); };
const encode = entity => Buffer.from(FeedMessage.encode({ header: HEADER, entity }).finish());
const lenPrefixed = (tag, ...parts) => { const b = Buffer.concat(parts.map(p => Buffer.from(p))); assert.ok(b.length < 128); return Buffer.concat([Buffer.from([tag, b.length]), b]); };

// ---------- 样本 ----------
const STOPS = ['A', 'B', 'C1', 'Aa', 'BB', 'é站', 'x'.repeat(200)], TRIPS = ['t1', 't2', 't3', 't4', 't9'], VEHS = ['v1', 'v2'];
function edgeCases() {
  const one = (tripUpdate, id = 'e') => ({ id, tripUpdate: { trip: { tripId: 't1', routeId: '29' }, vehicle: { id: 'v1' }, ...tripUpdate } });
  const at = (arrival, more) => ({ stopId: 'A', arrival, ...more });
  const cases = {
    空: [], 没有预测: [one({})], 只有整趟延误: [one({ delay: 0 })],
    明确的零: [one({ delay: 90, stopTimeUpdate: [at({ time: NOW + 60, delay: 0 })] })],
    时间为零看发车: [one({ stopTimeUpdate: [at({ time: 0 }, { departure: { time: NOW + 5, scheduledTime: NOW - 5 } })] })],
    全都过站取最后一站: [one({ stopTimeUpdate: [at({ time: NOW - 900, delay: 1 }), at({ time: NOW - 800, delay: 2 }, { stopId: 'B' })] })],
    取消的车次: [one({ trip: { tripId: 't1', scheduleRelationship: 3 }, stopTimeUpdate: [at({ time: NOW + 60, delay: 3 })] })],
    跳过的站: [one({ stopTimeUpdate: [at({ time: NOW + 60, delay: 3 }, { scheduleRelationship: 1 }), at({ time: NOW + 90 }, { stopId: 'B' })] })],
    负延误和负时间: [one({ stopTimeUpdate: [at({ time: -5, delay: -2147483648 }), at({ time: NOW, delay: -60 }, { stopId: 'B' })] })],
    超过32位的时间: [one({ stopTimeUpdate: [at({ time: 2 ** 33 + 7, scheduledTime: 2 ** 33 })] })],
    没有站号: [one({ stopTimeUpdate: [{ arrival: { time: NOW + 60, delay: 5 } }] })],
    很长和非ASCII的站号: [one({ stopTimeUpdate: STOPS.map(stopId => at({ time: NOW + 60 }, { stopId })) })],
    少见字段: [one({ stopTimeUpdate: [at({ time: NOW + 60, uncertainty: 9 }, { departureOccupancyStatus: 2, stopTimeProperties: { assignedStopId: 'B' } })] })],
    重复的车次后者为准: [one({ delay: 1 }), one({ delay: 2 }, 'f'), { id: 'g', vehicle: { position: { latitude: 1, longitude: 2 } } }],
  };
  const full = encode(cases.明确的零);
  const stopTime = lenPrefixed(0x12, [0x22, 1, 65, 0x12, 2, 0x10, 5, 0x12, 2, 0x08, 7, 0x9a, 0x06, 1, 1]);   // arrival 拆成两段，加未知字段
  const parts = [lenPrefixed(0x1a, lenPrefixed(0x0a, [0x0a, 2, 0x74, 0x39]), stopTime), lenPrefixed(0x1a, lenPrefixed(0x0a, [0x2a, 1, 0x37]), stopTime, [0x28, 4])];   // trip_update 拆成两段
  return [
    ...Object.entries(cases).map(([label, entity]) => [encode(entity), label]),
    [Buffer.concat([full, Buffer.from([0x9a, 0x06, 3, 1, 2, 3])]), 'feed 里的未知字段'],
    [Buffer.concat([full, lenPrefixed(0x12, [0x0a, 1, 65], ...parts)]), '拆成几段的消息'],
  ];
}

function randomFeeds(n) {
  let seed = 42;
  const R = () => (seed = Math.imul(seed, 1103515245) + 12345 & 0x7fffffff) / 0x80000000, pick = a => a[Math.floor(R() * a.length)];
  const some = o => Object.fromEntries(Object.entries(o).filter(() => R() < 0.7).map(([k, f]) => [k, f()]));
  const time = () => pick([0, NOW - 1000, NOW - 31, NOW - 30, NOW + 60, NOW + 900, -5, 2 ** 33 + 7]);
  const event = () => some({ delay: () => pick([0, -60, 120]), time, scheduledTime: time });
  const stop = () => some({ stopSequence: () => Math.floor(R() * 300), stopId: () => pick([...STOPS, '']), arrival: event, departure: event, scheduleRelationship: () => pick([0, 0, 1, 2]) });
  const update = () => ({
    ...some({ vehicle: () => some({ id: () => pick([...VEHS, '']), label: () => 'L' }), delay: () => pick([0, -30, 90]), timestamp: time }),
    trip: some({ tripId: () => pick([...TRIPS, '']), routeId: () => pick(['1', '29']), scheduleRelationship: () => pick([0, 0, 1, 3]) }),
    stopTimeUpdate: Array.from({ length: Math.floor(R() * 7) }, stop),
  });
  return Array.from({ length: n }, (_, i) => [encode(Array.from({ length: Math.floor(R() * 7) }, (_, k) => ({ id: 'e' + k, ...some({ tripUpdate: update }) }))), `随机第 ${i} 个`]);
}

// ---------- 对照组：官方解码器全部解开，按原来的算法算 ----------
const has = (o, k) => !!o && Object.hasOwn(o, k);
const evDelay = e => has(e, 'delay') ? e.delay : has(e, 'time') && has(e, 'scheduledTime') ? Number(e.time) - Number(e.scheduledTime) : null;
const timeOf = u => Number(u.arrival?.time ?? 0) || Number(u.departure?.time ?? 0);
function expected(buf) {
  const byTrip = new Map(), byVeh = new Map(), stops = new Map(), trips = new Map(), vehs = new Map();
  const feed = FeedMessage.decode(buf);
  for (const { tripUpdate: tu } of feed.entity) {
    if (!tu) continue;
    const tripId = tu.trip.tripId || null, vehicleId = tu.vehicle?.id || null, all = tu.stopTimeUpdate;
    const next = all.find(u => timeOf(u) >= NOW - 30) || all.at(-1);
    const d = (next && (evDelay(next.arrival) ?? evDelay(next.departure))) ?? (has(tu, 'delay') ? tu.delay : null);
    if (d != null && tripId) byTrip.set(tripId, d);
    if (d != null && vehicleId) byVeh.set(vehicleId, d);
    if (tripId) trips.set(tripId, tu);
    if (vehicleId) vehs.set(vehicleId, tu);
    if (tu.trip.scheduleRelationship !== 3) for (const u of all) {
      if (!u.stopId || u.scheduleRelationship === 1 || !timeOf(u)) continue;
      if (!stops.has(u.stopId)) stops.set(u.stopId, []);
      stops.get(u.stopId).push({ tripId, routeId: tu.trip.routeId || null, time: timeOf(u), delay: evDelay(u.arrival) ?? evDelay(u.departure), vehicleId });
    }
  }
  return { count: feed.entity.length, byTrip, byVeh, stops, trips, vehs };
}
// 读出来的内容与官方解码器逐字段相同，按站查到的也是同样几条
function sameFeed(buf, label) {
  const got = decodeTripFeed(buf), want = FeedMessage.decode(buf), plain = m => FeedMessage.toObject(m, { longs: String });
  assert.deepEqual(plain(got), plain(want), label);
  const find = indexStops(got), all = want.entity.flatMap(({ tripUpdate: tu }) => (tu?.stopTimeUpdate || []).map(u => [tu.trip, u]));
  for (const id of [...STOPS, 'nope', '', undefined, null]) assert.deepEqual(find(id).map(([tu, u]) => [tu.trip, u]), all.filter(([, u]) => id && u.stopId === id), `${label} 站 ${id}`);
}
// server/realtime.js 给出的延误、到站、逐站列表与原来的算法相同
async function sameResults(buf, label) {
  const a = agency(), s = await load(buf, a), e = expected(buf);
  assert.equal(s.error, null, label);
  assert.equal(s.feedTs, NOW);
  assert.equal(feedStatus(a, 'tripUpdates').count, e.count, label);
  assert.deepEqual(tripDelays(s), { byTrip: e.byTrip, byVeh: e.byVeh }, label);
  for (const id of [...STOPS, 'nope', '', undefined, null]) assert.deepEqual(arrivalsAt(s, id), e.stops.get(id) || [], `${label} 站 ${id}`);
  for (const t of [...TRIPS, 'nope', null]) for (const v of [...VEHS, null]) {
    const got = tripUpdateOf(s, t, v), want = e.trips.get(t) || e.vehs.get(v) || null;
    assert.equal(!got, !want, label);
    assert.deepEqual(got?.trip, want?.trip, label);
    assert.deepEqual(tripStops(got, null, NOW), tripStops(want, null, NOW), `${label} 车次 ${t}/${v}`);
  }
}

test('只解码用得到的预测：算延误时每趟车一条，查站时只有那一站的', async t => {
  const stop = i => ({ stopId: 'S' + i, arrival: { time: NOW + 60 * i, delay: i } });
  const buf = encode(Array.from({ length: 20 }, (_, k) => ({ id: 'e' + k, tripUpdate: { trip: { tripId: 't' + k }, stopTimeUpdate: Array.from({ length: 50 }, (_, i) => stop(i)) } })));
  const spy = t.mock.method(TripUpdate.StopTimeUpdate, 'decode'), used = () => { const n = spy.mock.callCount(); spy.mock.resetCalls(); return n; };
  const s = await load(buf);
  assert.equal(used(), 0);
  assert.equal(tripDelays(s).byTrip.size, 20);
  assert.equal(used(), 20);
  assert.equal(arrivalsAt(s, 'S7').length, 20);
  assert.ok(used() <= 40, '只有同一个桶里的预测');
  assert.equal(tripStops(tripUpdateOf(s, 't3'), null, NOW).stops.length, 50);
  assert.equal(used(), 50);
});

test('边界情况和随机 feed：读出来的内容与官方解码一致', () => {
  for (const [buf, label] of [...edgeCases(), ...randomFeeds(300)]) sameFeed(buf, label);
});

test('边界情况和随机 feed：延误、到站、逐站列表与原算法一致', async () => {
  for (const [buf, label] of [...edgeCases(), ...randomFeeds(300)]) await sameResults(buf, label);
});

test('下载断在任何一个字节、预测里有坏字节：和官方解码一样拒收，旧数据还在', async () => {
  const stopTimeUpdate = [{ stopSequence: 1, stopId: 'A', arrival: { time: NOW + 60, delay: 5 } }, { stopSequence: 2, stopId: 'B', arrival: { time: NOW + 90 } }];
  const buf = encode([1, 2].map(i => ({ id: 'e' + i, tripUpdate: { trip: { tripId: 't' + i }, stopTimeUpdate, vehicle: { id: 'v' + i } } })));
  const ok = b => { try { FeedMessage.decode(b); return true; } catch { return false; } };
  const badStop = inner => Buffer.concat([buf, lenPrefixed(0x12, [0x0a, 1, 65], lenPrefixed(0x1a, [0x0a, 0], lenPrefixed(0x12, inner)))]);
  const broken = [
    ...Array.from(buf, (_, n) => buf.subarray(0, n)),
    badStop([0x08, ...Array(10).fill(0xff), 1]),            // varint 超过 10 字节
    badStop([0x12, 12, 0x10, ...Array(10).fill(0xff), 1]),  // 同上，在 arrival 里
    badStop([0x22, 100, 65]),                               // 站号长度越过文件末尾
    badStop([0x0f]),                                        // 不存在的字段类型
  ];
  let refused = 0;
  for (const [i, b] of broken.entries()) {
    const a = agency(), old = (await load(buf, a)).feed;
    const s = await getFeed({ ...a, enabled: false }, 'tripUpdates'); s.fetchedAt = 0;   // 让它过期
    await load(b, a);
    assert.equal(!s.error, ok(b), `第 ${i} 个`);
    if (!s.error) continue;
    refused++;
    assert.equal(s.feed, old);
    assert.equal(feedStatus(a, 'tripUpdates').state, 'stale');
    assert.equal(arrivalsAt(s, 'B').length, 2);
  }
  assert.ok(refused > buf.length - 5 && !ok(broken.at(-1)), '绝大多数截断都应拒收');
});
