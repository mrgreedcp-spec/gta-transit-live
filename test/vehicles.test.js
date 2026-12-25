// /api/vehicles：缓存后的回答必须和逐次生成的完全一样，任何一份数据变了都要跟着变；压缩流必须是一个普通 gzip 流。
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import GtfsRt from 'gtfs-realtime-bindings';

process.env.GO_API_KEY = 'test-key';
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-17T13:00:00Z') });
const { FeedMessage } = GtfsRt.transit_realtime;
const IDS = ['ttc', 'miway', 'brampton', 'yrt', 'durham'], KINDS = ['vehicles', 'trips', 'Trains', 'Buses'];
const HOST = { 'bustime.ttc.ca': 'ttc', 'www.miapp.ca': 'miway', 'gtfs-rt-merge.prod.bt-cadavl.com': 'brampton', 'rtu.york.ca': 'yrt', 'drtonline.durhamregiontransit.com': 'durham' };
const ver = { vehicles: 1, trips: 1, Trains: 1, Buses: 1 }, fail = new Set(), hang = new Set();
let fetched = [];

function feed(id, kind) {
  const n = 40 + IDS.indexOf(id) * 7, ts = Math.floor(Date.now() / 1000), k = ver[kind];
  const entity = Array.from({ length: n }, (_, i) => {
    const trip = i % 9 ? { tripId: `${id}-t${i}`, routeId: i % 4 ? `r${i % 5}` : undefined } : undefined, vehicle = { id: `${id}${i}`, label: i % 3 ? `车 "${i}"` : undefined };
    if (kind === 'trips') return i % 6 === 5 ? { id: 'n' + i } : { id: 't' + i, tripUpdate: { trip: trip || {}, vehicle, stopTimeUpdate: [{ stopId: 's', arrival: { time: ts + 60, delay: i * k } }] } };
    if (i === 3) return { id: 'nopos', vehicle: { vehicle } };
    return { id: 'v' + i, vehicle: { trip, vehicle, timestamp: i % 5 ? ts - i : undefined, position: { latitude: 43.5 + i * 0.01 + k * 0.001, longitude: -79.7 + i * 0.013, bearing: i % 2 ? i * 3.3 : undefined } } };
  });
  return FeedMessage.encode(FeedMessage.create({ header: { gtfsRealtimeVersion: '2.0', timestamp: ts }, entity })).finish();
}
const goAnswer = kind => ({ Metadata: { ErrorCode: '200' }, Trips: { Trip: Array.from({ length: 12 }, (_, i) => ({ TripNumber: String(100 + i), LineCode: i % 2 ? 'LW' : '21', Latitude: 43.6 + i * 0.02 + ver[kind] * 0.001,
  Longitude: -79.5 + i * 0.02, Display: 'LW - Union', ModifiedDate: '2026-11-17 07:59:50', DelaySeconds: i * ver[kind] })) } });
globalThis.fetch = async u => {
  const url = new URL(u), go = url.pathname.match(/ServiceataGlance\/(\w+)\/All/);
  const id = go ? 'go' : HOST[url.hostname], kind = go ? go[1] : /trip/i.test(url.pathname) ? 'trips' : 'vehicles';
  fetched.push(`${id}/${kind}`);
  if (hang.has(kind)) return new Promise(() => {});
  if (fail.has(kind) || fail.has(id)) return new Response('', { status: 502 });
  return go ? Response.json(goAnswer(kind)) : new Response(feed(id, kind));
};

const { AGENCIES, byId } = await import('../server/agencies.js');
const { getFeed, vehiclesOf, tripDelays } = await import('../server/realtime.js');
const { store } = await import('../server/static.js');
const { goGet, goVehicles, goStatus } = await import('../server/go.js');
const { vehiclesAnswer } = await import('../server/vehicles.js');
const schedule = color => ({ routes: new Map([...Array(5)].map((_, i) => ['r' + i, [String(i), '线 ' + i, color, i ? 3 : 0, '']]).concat([['01-LW', ['LW', 'Lakeshore', color, 2, '']]])),
  trips: new Map([...Array(80)].flatMap((_, i) => IDS.map(id => [`${id}-t${i}`, [`r${i % 5}`, `往 ${color}`, 0, -1]]))) });
for (const a of AGENCIES) store[a.id] = schedule('112233');

// 对照：原来逐次生成的写法
async function uncached(ids, bbox) {
  let vehicles = (await Promise.all(ids.map(id => byId[id]).map(async a => {
    if (a.goApi) { try { return await goVehicles(store[a.id]); } catch { return []; } }
    const [s, tu] = await Promise.all([getFeed(a, 'vehicles'), getFeed(a, 'tripUpdates', 1500)]);
    return vehiclesOf(a, s, store[a.id], tripDelays(tu));
  }))).flat();
  const b = (bbox || '').split(',').map(Number);
  if (b.length === 4 && b.every(Number.isFinite)) {
    const [w, so, e, n] = b, dx = (e - w) * 0.2, dy = (n - so) * 0.2;
    vehicles = vehicles.filter(v => v.lon >= w - dx && v.lon <= e + dx && v.lat >= so - dy && v.lat <= n + dy);
  }
  return JSON.stringify({ now: Math.floor(Date.now() / 1000), vehicles });
}
// 严格解压：一个 gzip 成员、没有多余字节、CRC 和长度都对
function unzip(body) {
  assert.deepEqual([...body.subarray(0, 4)], [31, 139, 8, 0]);
  const { buffer, engine } = zlib.inflateRawSync(body.subarray(10), { info: true });
  assert.equal(engine.bytesWritten, body.length - 18, '最后一块之后只剩 8 字节校验');
  assert.equal(body.readUInt32LE(body.length - 8), zlib.crc32(buffer));
  assert.equal(body.readUInt32LE(body.length - 4), buffer.length);
  assert.deepEqual(zlib.gunzipSync(body), buffer);
  return buffer.toString();
}
const ask = async (ids, bbox, gzip = true) => {
  const { headers, body } = await vehiclesAnswer(ids.map(id => byId[id]), bbox, gzip);
  assert.equal(headers['content-length'], body.length);
  const text = headers['content-encoding'] ? unzip(body) : body.toString();
  assert.equal(!!headers['content-encoding'], gzip && Buffer.byteLength(text) > 1024);
  assert.equal(headers.vary, headers['content-encoding'] ? 'accept-encoding' : undefined);
  return text;
};
const ALL = AGENCIES.map(a => a.id);
const SETS = Array.from({ length: 64 }, (_, m) => ALL.filter((_, i) => m >> i & 1));
const BOXES = [null, '', '-79.6,43.6,-79.4,43.8', '-79.52,43.61,-79.50,43.63', '0,0,1,1', '-80,43,-78,45', '1,2,3', 'a,b,c,d', ',,,'];
async function same(what, sets = SETS.filter((_, i) => i % 7 === 0)) {   // 含空集和全部机构
  for (const ids of sets) for (const bbox of BOXES) for (const gzip of [true, false]) assert.equal(await ask(ids, bbox, gzip), await uncached(ids, bbox), `${what} [${ids}] bbox=${bbox}`);
}
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
// 让全部数据过期。分两步走：如果有排好的后台刷新（提前刷新的 PR），先让它跑完，再等它的结果也过期
const expire = async () => { mock.timers.tick(17001); await flush(); mock.timers.tick(22001); };
// 过期后可以先给旧数据、同时在后台拉新的，所以问两次，看第二次
const askNew = async ids => { await ask(ids); await flush(); return ask(ids); };

test('64 种机构组合 × 9 种 bbox：和逐次生成逐字节相同', async () => {
  await same('首次', SETS);
  assert.deepEqual(await ask(['yrt', 'ttc', 'yrt']), await uncached(['yrt', 'ttc', 'yrt']));   // 顺序和重复照旧
  assert.equal(JSON.parse(await ask(ALL)).vehicles.length, 40 + 47 + 54 + 61 + 68 - 5 + 24);
});

test('任何一份数据变了，下一次回答就跟着变', async () => {
  for (const kind of KINDS) {
    const before = JSON.parse(await ask(ALL)).vehicles;
    await expire(); ver[kind]++;
    const text = await askNew(ALL);
    assert.equal(text, await uncached(ALL), kind);
    assert.notDeepEqual(JSON.parse(text).vehicles.map(v => [v.lat, v.delaySec]), before.map(v => [v.lat, v.delaySec]), kind);
  }
  await same('实时数据变了');
  store.miway = schedule('445566'); store.go = schedule('778899');   // 时刻表更新：不等实时数据过期
  const v = JSON.parse(await ask(ALL)).vehicles;
  assert.ok(v.some(x => x.agency === 'miway' && x.routeColor === '#445566' && x.headsign === '往 445566'));
  assert.ok(v.some(x => x.agency === 'go' && x.routeColor === '#778899'));
  await same('时刻表变了');
});

test('各份数据过期时间不同：只有一份先更新，几秒前刚算好的结果也要重算', async () => {
  const pull = { vehicles: () => getFeed(byId.ttc, 'vehicles'), trips: () => getFeed(byId.ttc, 'tripUpdates'), Trains: () => goGet('ServiceataGlance/Trains/All'), Buses: () => goGet('ServiceataGlance/Buses/All') };
  for (const kind of KINDS) {
    await expire(); await pull[kind]();        // 这一份先取
    mock.timers.tick(8000);
    const before = await ask(ALL);       // 8 秒后取其余几份，算好
    ver[kind]++; mock.timers.tick(7001); // 只有先取的那份过期
    const text = await askNew(ALL);
    assert.equal(text, await uncached(ALL), kind);
    assert.notEqual(text.slice(text.indexOf(',')), before.slice(before.indexOf(',')), kind);
  }
});

test('now 每次都是当前时间，车辆部分不重新压缩', async t => {
  await expire();
  const a = await ask(ALL), z = t.mock.method(zlib, 'deflateRawSync');
  mock.timers.tick(7000);
  const b = await ask(ALL);
  assert.equal(JSON.parse(b).now - JSON.parse(a).now, 7);
  assert.equal(b.slice(b.indexOf(',')), a.slice(a.indexOf(',')));
  for (const ids of SETS) await ask(ids);
  assert.equal(z.mock.callCount(), 0);
});

test('刷新时同时来 60 个请求：每个源只取一次，每个机构只压缩一次，回答都对', async t => {
  await expire(); for (const k of KINDS) ver[k]++;
  fetched = [];
  const z = t.mock.method(zlib, 'deflateRawSync'), json = t.mock.method(JSON, 'stringify');
  const got = await Promise.all(Array.from({ length: 60 }, (_, i) => vehiclesAnswer((i % 2 ? ALL : SETS[i]).map(id => byId[id]), null, true)));
  assert.equal(z.mock.callCount(), 6);
  assert.equal(json.mock.calls.filter(c => Array.isArray(c.arguments[0])).length, 6);
  json.mock.restore();
  assert.equal(fetched.length, 12); assert.equal(new Set(fetched).size, 12);
  for (const [i, r] of got.entries()) assert.equal((r.headers['content-encoding'] ? unzip(r.body) : r.body.toString()), await uncached(i % 2 ? ALL : SETS[i]));
});

test('源失败、只有 GO 一半失败、延误慢：和逐次生成相同，恢复后用新数据', async () => {
  for (const bad of [['vehicles'], ['trips'], ['Trains'], ['Buses'], ['Trains', 'Buses'], ['ttc', 'go'], KINDS]) {
    await expire(); for (const k of KINDS) ver[k]++;
    for (const k of bad) fail.add(k);
    await same('失败 ' + bad);
    const st = goStatus(); await uncached(['go']); assert.deepEqual(goStatus(), st);
    fail.clear(); await expire(); for (const k of KINDS) ver[k]++;
    const text = await askNew(ALL);   // 先触发重试并等它完成
    assert.equal(text, await uncached(ALL), '恢复 ' + bad);
    assert.equal(JSON.parse(text).vehicles.length, 289);
    assert.equal(goStatus().count, 24);
  }
  await expire(); ver.vehicles++; hang.add('trips');   // 延误源不回应：1.5 秒后用旧延误
  const p = ask(['ttc', 'yrt']); await flush();
  mock.timers.tick(1500);
  const v = JSON.parse(await p).vehicles;
  assert.equal(v[0].lat.toFixed(3), (43.5 + ver.vehicles * 0.001).toFixed(3));
  assert.equal(v.find(x => x.id === 'ttc7').delaySec, 7 * ver.trips);
});

test('数据没变也最多用 15 秒：以后按时间过滤车辆时不会留下过期的车', async t => {
  hang.clear(); fail.add('miway'); await expire();
  await ask(['miway']);
  const z = t.mock.method(zlib, 'deflateRawSync');
  mock.timers.tick(14000); await ask(['miway']); assert.equal(z.mock.callCount(), 0);
  mock.timers.tick(1001); await ask(['miway']); assert.equal(z.mock.callCount(), 1);
});
