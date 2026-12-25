// 车辆增量：前端还原出来的列表必须和同一时刻的完整回答逐字段相等（顺序也一样）。
// 服务器跑真的 vehicles.js，还原用真的 public/app.js（在 vm 里取出函数），中间走真的 JSON / gzip。随机数固定种子，时间用假时钟。
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { readFile } from 'node:fs/promises';
import GtfsRt from 'gtfs-realtime-bindings';

process.env.GO_API_KEY = 'test-key';
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-17T13:00:00Z') });
let seed = 1;
const rnd = () => { let t = seed += 0x6d2b79f5; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 2 ** 32; }, // mulberry32
  int = n => Math.floor(rnd() * n), pick = l => l[int(l.length)];

// ---------- 会动的假车队 ----------
const { FeedMessage } = GtfsRt.transit_realtime;
const HOST = { 'bustime.ttc.ca': 'ttc', 'www.miapp.ca': 'miway', 'gtfs-rt-merge.prod.bt-cadavl.com': 'brampton', 'rtu.york.ca': 'yrt', 'drtonline.durhamregiontransit.com': 'durham' };
const IDS = ['ttc', 'go', 'miway', 'brampton', 'yrt', 'durham'], fleet = {}, failing = new Set();
let nextId = 1;
const sec = () => Math.floor(Date.now() / 1000);
const newVeh = () => ({ id: 'v' + nextId++, label: pick([undefined, 'same', '车 "9"', '0']), trip: int(4) ? int(60) : null, lat: 43.6 + rnd() * 0.3, lon: -79.7 + rnd() * 0.5,
  bearing: int(3) ? int(360) : null, ts: int(5) ? sec() - int(60) : null, delay: int(4) ? int(900) - 300 : null, load: int(9), cars: pick([null, '10', undefined]) });
for (const id of IDS) fleet[id] = Array.from({ length: id === 'durham' ? 3 : 25 + int(20) }, newVeh);
function move() { // 平常的变化：动一点、停着、换班、上下线；偶尔来一次大变
  for (const id of IDS) {
    let l = fleet[id];
    for (const v of l) {
      if (int(3)) { v.lat += (rnd() - 0.5) * 0.004; v.lon += (rnd() - 0.5) * 0.005; v.ts = sec() - int(60); }
      if (!int(3)) v.delay = int(5) ? int(900) - 300 : null;
      if (!int(6)) v.bearing = int(4) ? int(360) + (id === 'go' ? 0.5 : 0) : null;
      if (!int(15)) Object.assign(v, { trip: int(4) ? int(60) : null, load: int(9) });
      if (!int(60)) Object.assign(v, pick([{ lat: 0, lon: 0 }, { lat: -1e-7, lon: 12.3456789 }, { lat: 89.99, lon: 179.99 }, { ts: null }, { label: 'new' }]));
    }
    l = l.filter(() => int(25));
    while (l.length < 25 && id !== 'durham') l.splice(int(l.length + 1), 0, newVeh());
    if (!int(8)) l.sort(() => rnd() - 0.5);        // 源换了顺序
    if (!int(12) && l.length) l.push({ ...pick(l), lat: 43.7 }); // 同一个车号出现两次
    if (!int(30)) l = [];
    fleet[id] = l;
  }
}
const msg = entity => FeedMessage.encode(FeedMessage.create({ header: { gtfsRealtimeVersion: '2.0', timestamp: Math.floor(Date.now() / 1000) }, entity })).finish();
const desc = v => ({ id: v.id, label: v.label === 'same' ? v.id : v.label });
globalThis.fetch = async u => {
  const url = new URL(u), go = url.pathname.match(/ServiceataGlance\/(\w+)\/All/), id = go ? 'go' : HOST[url.hostname], trips = /trip/i.test(url.pathname);
  if (failing.has(id)) return new Response('', { status: 502 });
  if (go) return Response.json({ Trips: { Trip: fleet.go.filter((_, i) => (i % 3 === 0) === (go[1] === 'Trains')).map(v => ({ TripNumber: v.id, LineCode: v.trip == null ? 'XX' : 'L' + v.trip % 5, Latitude: v.load % 2 ? +v.lat.toFixed(6) : v.lat, Longitude: +v.lon.toFixed(6),
    Course: v.bearing, Display: 'to ' + v.trip, ModifiedDate: v.ts && `2026-11-17 07:${10 + v.ts % 40}:00`, DelaySeconds: v.delay, OccupancyPercentage: v.load * 10, NextStopCode: 'S' + v.load, Cars: v.cars })) } });
  return new Response(msg(fleet[id].map((v, i) => trips
    ? { id: 't' + i, tripUpdate: { trip: {}, vehicle: { id: v.id }, ...(v.delay == null ? {} : { delay: v.delay }) } }
    : { id: 'e' + i, vehicle: { trip: v.trip == null ? undefined : { tripId: `${id}-${v.trip}` }, vehicle: desc(v), timestamp: v.ts ?? undefined, position: { latitude: v.lat, longitude: v.lon, bearing: v.bearing ?? undefined } } })));
};

const { byId, AGENCIES } = await import('../server/agencies.js');
const { store } = await import('../server/static.js');
for (const a of AGENCIES) store[a.id] = { routes: new Map([...Array(7)].map((_, i) => ['r' + i, [String(i), '线 ' + i, i ? '11223' + i : '', i % 4, '']])),
  trips: new Map([...Array(60)].map((_, i) => [`${a.id}-${i}`, [`r${i % 7}`, `往 ${i % 11}`, 0, -1]])) };
let boots = 0;
const boot = async () => (await import(`../server/vehicles.js?boot=${++boots}`)).vehiclesAnswer; // 每次都是一个刚启动的服务器

// ---------- 前端 ----------
const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const unpack = vm.runInNewContext(`${app.slice(app.indexOf('function unpackVehicles'), app.indexOf('let vehBase'))}; unpackVehicles`);
const plain = x => JSON.parse(JSON.stringify(x));
const read = ({ headers, body }) => JSON.parse(headers['content-encoding'] ? zlib.gunzipSync(body) : body);
const noNull = l => l.map(v => Object.fromEntries(Object.entries(v).filter(([, x]) => x != null))); // 「没有这个字段」和 null 对前端一样
const kept = r => r.parts.reduce((n, p) => n + p.k.reduce((m, c, i) => m + (i % 2 && p.k[i - 1] >= 0 ? c : 0), 0), 0);

test('随机 1000 步：换数据、换视野、丢回答、乱序、重启、换机构，还原结果始终等于完整回答', async () => {
  let answer = await boot(), base = null, box = null, ids = IDS, lost = 0, full = 0, delta = 0;
  const waiting = []; // 迟到的回答
  for (let step = 0; step < 1000; step++) {
    if (int(4)) { mock.timers.tick(pick([3000, 15001, 20000, 20000, 20000, 60000])); move(); }
    if (!int(6)) { const w = -79.7 + rnd() * 0.3, s = 43.6 + rnd() * 0.2, d = pick([0.05, 0.1, 0.3]); box = int(4) ? [w, s, w + d, s + d].map(x => x.toFixed(4)).join() : null; }
    if (!int(12)) ids = IDS.filter(() => int(3)).sort(() => rnd() - 0.5);
    if (!int(6)) failing.clear(); else if (!int(20)) failing.add(pick(IDS));
    if (!int(40)) answer = await boot();
    const list = (ids.length ? ids : ['ttc']).map(id => byId[id]), gzip = int(5) > 0, since = base?.id || '';
    const [whole, got] = await Promise.all([answer(list, box, gzip), answer(list, box, gzip, since)]);
    const want = read(whole), r = read(got), mine = base;
    assert.equal(r.now, want.now); assert.equal(r.vehicles, undefined);
    if (!int(8)) { lost++; continue; }                     // 丢了：手上还是旧的那份，下次用它的编号再要
    if (!int(10)) waiting.push([r, mine, want]);           // 迟到：前端不会画它，但它只跟当时那份有关，任何时候还原都对
    const out = plain(unpack(r.parts, mine?.list || []));
    assert.deepEqual(noNull(out), noNull(want.vehicles), `第 ${step} 步 [${ids}] ${box}`);
    kept(r) ? delta++ : full++;
    base = { id: r.id, list: out };
  }
  for (const [r, mine, want] of waiting) assert.deepEqual(noNull(plain(unpack(r.parts, mine?.list || []))), noNull(want.vehicles));
  assert.ok(delta > 600 && full > 30 && lost > 70, `增量 ${delta} 完整 ${full} 丢 ${lost}`);
  failing.clear();
});

test('不带 since 的请求（旧前端、其他调用方）和原来一样；乱写的 since 得到完整内容', async () => {
  const answer = await boot(), list = IDS.map(id => byId[id]);
  const old = read(await answer(list, null, true));
  assert.deepEqual(Object.keys(old), ['now', 'vehicles']);
  const { id } = read(await answer(list, null, true, '')), other = await boot();
  for (const since of ['', 'x', '_', '__', '___1,2,3,4', id.replace(/^./, '!'), id.split('_')[0], id + '1,2,3', id + 'x', id.split('_')[0] + '_1e9.-1.NaN.%00_', id.split('_')[0] + '_' + '9.'.repeat(3000)]) {
    const r = read(await answer(list, null, true, since));
    assert.equal(kept(r), 0, since); assert.deepEqual(noNull(plain(unpack(r.parts, []))), noNull(old.vehicles));
  }
  assert.equal(kept(read(await other(list, null, true, id))), 0);   // 重启后不认识旧编号
  assert.ok(kept(read(await answer(list, null, true, id))) > 0);
});

test('没动的车几乎不占字节；离开视野的车会消失，回来的车会出现', async () => {
  for (const id of IDS) fleet[id] = Array.from({ length: 300 }, () => ({ ...newVeh(), ts: sec() })); // 没有自己时间的车会用整份数据的时间，每次都变
  mock.timers.tick(60000);   // 够久，一定取到新数据
  const answer = await boot(), list = [byId.ttc, byId.go], first = await answer(list, null, true, ''), a = read(first), all = plain(unpack(a.parts, []));
  assert.equal(all.length, 600);
  mock.timers.tick(15001);
  const again = await answer(list, null, true, a.id);
  assert.ok(again.body.length * 20 < first.body.length, `${first.body.length} -> ${again.body.length}`);
  const zoomed = read(await answer(list, '-79.6,43.65,-79.4,43.75', true, a.id)), few = plain(unpack(zoomed.parts, all));
  assert.ok(few.length > 20 && few.length < 400);
  assert.equal(zoomed.parts.flatMap(p => p.l).length, 0);           // 放大：车都在手上，一辆都不用重发
  const back = plain(unpack(read(await answer(list, null, true, zoomed.id)).parts, few));
  assert.deepEqual(noNull(back), noNull(all));
});

test('同一个版本差别只压缩一次；每个机构最多留 5 个旧版本，更旧的发完整一份', async t => {
  for (const v of fleet.ttc) v.ts = null;
  const answer = await boot(), list = [byId.ttc], ids = [];
  for (let i = 0; i < 7; i++) { ids.push(read(await answer(list, null, true, ids.at(-1) || '')).id); mock.timers.tick(60000); }
  await answer(list, null, true, '');
  const z = t.mock.method(zlib, 'deflateRawSync'), kepts = [];
  for (const id of ids) kepts.push(kept(read(await answer(list, null, true, id))) > 0);
  assert.deepEqual(kepts, [false, false, false, true, true, true, true]);
  assert.equal(z.mock.callCount(), 4);   // 4 个旧版本各一次；认不出的都用同一份完整的，上面已经压过
  for (const id of ids) await answer(list, null, true, id);
  assert.equal(z.mock.callCount(), 4);
});
