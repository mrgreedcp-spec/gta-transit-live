// 实时源挂住或报错时，用户请求不能一次次重新等。假 fetch + 假时钟，不真的等。
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import GtfsRt from 'gtfs-realtime-bindings';

process.env.GO_API_KEY = 'test';   // 必须在载入 go.js 之前设好，否则会去读钥匙串
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1.7e12 });
AbortSignal.timeout = ms => { const c = new AbortController(); setTimeout(() => c.abort(Object.assign(new Error('aborted'), { name: 'TimeoutError' })), ms); return c.signal; };

const { FeedMessage } = GtfsRt.transit_realtime;
const { getFeed } = await import('../server/realtime.js');

// source(url) 返回 'hang' | 状态码 | { ms, body }；calls 记下每次上游请求的时刻
let source, calls;
beforeEach(() => { calls = []; });
globalThis.fetch = (url, { signal }) => {
  calls.push([Date.now(), url]);
  const r = source(url);
  return new Promise((ok, no) => {
    signal.addEventListener('abort', () => no(signal.reason));
    if (r === 'hang') return;
    if (typeof r === 'number') return ok({ ok: false, status: r });
    setTimeout(() => ok({ ok: true, status: 200, arrayBuffer: async () => r.body, json: async () => r.body }), r.ms ?? 0);
  });
};
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
const pass = async ms => { for (let t = 0; t < ms; t += 100) { mock.timers.tick(100); await flush(); } };
// 等 p 完成，返回结果和用掉的（假）时间
async function timed(p) {
  const t0 = Date.now(); let r = null;
  p.then(value => { r = { value, ms: Date.now() - t0 }; }, e => { r = { error: e.message, ms: Date.now() - t0 }; });
  await flush();
  while (!r) { assert.ok(Date.now() - t0 < 60000, '一分钟还没返回'); await pass(100); }
  return r;
}
const feedAt = (sec, ms) => ({ ms, body: FeedMessage.encode(FeedMessage.create({ header: { gtfsRealtimeVersion: '2.0', timestamp: sec }, entity: [] })).finish() });
const agency = id => ({ id, enabled: true, vehiclesUrl: `http://${id}/v`, tripUpdatesUrl: `http://${id}/t` });

// ---------- GTFS-RT ----------
test('源挂住：第一次等满上限，之后每 20 秒轮询都不再等，后台一直在重试', async () => {
  const a = agency('hole'); source = () => 'hang';
  assert.equal((await timed(getFeed(a, 'tripUpdates', 5000))).ms, 5000);
  for (let i = 0; i < 9; i++) { await pass(20000); assert.equal((await timed(getFeed(a, 'tripUpdates', 5000))).ms, 0, `第 ${i + 2} 次`); }
  assert.ok(calls.length >= 4, `只重试了 ${calls.length} 次`);
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i][0] - calls[i - 1][0] >= 30000, '同一时间只有一个请求');
});

test('两个人共用一次请求：等待从请求发出时算起，后来的人只等剩下的', async () => {
  const a = agency('share'); source = () => 'hang';
  const first = getFeed(a, 'vehicles', 4000);
  await pass(3000);
  assert.equal((await timed(getFeed(a, 'vehicles', 4000))).ms, 1000);
  await first;
  assert.equal((await timed(getFeed(a, 'vehicles', 4000))).ms, 0);
  assert.equal(calls.length, 1);
});

test('502：下一次轮询先用旧数据，不等；恢复后再下一次就是新数据', async () => {
  const a = agency('bad'); source = () => feedAt(100, 300);
  assert.equal((await timed(getFeed(a, 'vehicles'))).value.feedTs, 100);
  source = () => 502; await pass(20000);
  assert.equal((await timed(getFeed(a, 'vehicles'))).value.error, 'HTTP 502');
  source = () => feedAt(200, 300); await pass(20000);
  const back = await timed(getFeed(a, 'vehicles'));
  assert.equal(back.ms, 0); assert.equal(back.value.feedTs, 100);   // 新请求在后台跑
  await pass(20000);
  const next = await timed(getFeed(a, 'vehicles'));
  assert.equal(next.value.feedTs, 200); assert.equal(next.value.error, null);
});

test('隔了很久再来：不因为以前的失败而不等', async () => {
  const a = agency('idle'); source = () => 502;
  await timed(getFeed(a, 'vehicles'));
  source = () => feedAt(300, 900); await pass(61000);
  const r = await timed(getFeed(a, 'vehicles'));
  assert.equal(r.value.feedTs, 300); assert.equal(r.ms, 900);
});

test('strict（推送）：源刚失败过也照样等满，且不受别人先等了多久影响', async () => {
  const a = agency('push'); source = () => 502;
  await timed(getFeed(a, 'tripUpdates', 5000));
  source = () => feedAt(400, 7000); await pass(16000);
  assert.equal((await timed(getFeed(a, 'tripUpdates', 5000))).ms, 0);   // 用户请求：不等，只启动后台请求
  await pass(1000);
  const r = await timed(getFeed(a, 'tripUpdates', 8000, { strict: true }));
  assert.equal(r.value.feedTs, 400); assert.equal(r.ms, 6000); assert.equal(calls.length, 2);
});

// ---------- GO ----------
let n = 0;
const freshGo = () => import(`../server/go.js?t=${++n}`);   // 每个测试一份新的缓存和断线状态
const trip = no => ({ TripNumber: no, Latitude: 43.6, Longitude: -79.4, LineCode: 'LW', ModifiedDate: '2026-11-15 10:30:00' });
const glance = (no, ms = 300) => ({ ms, body: { Metadata: { ErrorCode: '200' }, Trips: { Trip: [trip(no)] } } });
const lines = (no, ms = 300) => ({ ms, body: { NextService: { Lines: [{ LineCode: 'LW', TripNumber: no, ScheduledDepartureTime: '2026-11-15 10:30:00' }] } } });
const okGo = url => (url.includes('/Trains/') ? glance('T1') : url.includes('/Buses/') ? glance('B1') : lines('S1'));
const labels = r => r.value.map(v => v.label);

test('GO 正常：列车和巴士同时取，顺序不变', async () => {
  const go = await freshGo(); source = okGo;
  const r = await timed(go.goVehicles(null));
  assert.equal(r.ms, 300); assert.deepEqual(labels(r), ['T1', 'B1']);
});

for (const [name, bad, first] of [['挂住', 'hang', 4000], ['502', 502, 0]]) {
  test(`GO ${name}：一直用上次的数据，满 60 秒后一直报错，中间不来回跳`, async () => {
    const go = await freshGo(); source = okGo;
    const t0 = Date.now(); await timed(go.goVehicles(null));
    source = () => bad; const seen = [];
    for (let k = 1; k <= 8; k++) {
      await pass(t0 + k * 20000 - Date.now());
      const r = await timed(go.goVehicles(null));
      assert.equal(r.ms, k === 1 ? first : 0, `第 ${k} 次`);
      seen.push(r.error ? 'error' : labels(r).join());
    }
    assert.deepEqual(seen, ['T1,B1', 'T1,B1', 'T1,B1', ...Array(5).fill('error')]);   // 60 秒时那份数据是 59.7 秒前拿到的
  });
}

test('GO 整个断了：没看过的站也不再各等一遍；后台重试最多 3 个', async () => {
  const go = await freshGo(); source = () => 'hang';
  assert.equal((await timed(go.goVehicles(null))).ms, 4000);
  await pass(15000); calls = [];
  for (let i = 0; i < 30; i++) { const r = await timed(go.goArrivals(`N${i}`, { maxWaitMs: 5000 })); assert.equal(r.ms, 0); assert.equal(r.error, 'timeout'); }
  assert.equal(calls.length, 3);
});

test('GO 恢复：最多三次轮询后就是新数据，之前的轮询不等', async () => {
  const go = await freshGo(); source = () => 'hang';
  for (let k = 0; k < 5; k++) { await timed(go.goVehicles(null)); await pass(20000); }
  source = okGo; const seen = [];
  for (let k = 0; k < 4; k++) { const r = await timed(go.goVehicles(null)); seen.push(r.error ? `error ${r.ms}` : `${labels(r)} ${r.ms}`); await pass(20000); }
  while (seen[0] === 'error 0') seen.shift();
  assert.ok(seen.length >= 2, '恢复得太晚'); assert.ok(seen.every(x => x === 'T1,B1 300'), seen.join());
  assert.equal((await timed(go.goArrivals('UN', { maxWaitMs: 5000 }))).value.length, 1);
});

test('GO 只有巴士坏：列车照常刷新，别的站照常等，巴士不再让人等', async () => {
  const go = await freshGo(); let k = 0;
  source = url => (url.includes('/Buses/') ? 'hang' : url.includes('/Trains/') ? glance('T' + k) : lines('S1'));
  assert.equal((await timed(go.goVehicles(null))).ms, 4000);
  for (k = 1; k < 8; k++) {
    await pass(20000);
    const r = await timed(go.goVehicles(null));
    assert.equal(r.ms, 300, `第 ${k + 1} 次`); assert.deepEqual(labels(r), ['T' + k]);
    const s = await timed(go.goArrivals('ST' + k, { maxWaitMs: 5000 }));
    assert.equal(s.ms, 300); assert.equal(s.value.length, 1);
  }
});

test('GO 某一站报错：不影响别的站', async () => {
  const go = await freshGo();
  source = url => (url.includes('/XX') ? { ms: 100, body: { Metadata: { ErrorCode: '204', ErrorMessage: 'No Content' } } } : okGo(url));
  assert.equal((await timed(go.goArrivals('XX'))).error, 'GO 204 No Content');
  assert.equal((await timed(go.goArrivals('UN'))).ms, 300);
});

test('GO strict（推送）：等到有结果，出错就抛错，不用旧数据', async () => {
  const go = await freshGo(); source = okGo;
  await timed(go.goArrivals('UN')); await pass(20000);
  source = () => 'hang';
  assert.equal((await timed(go.goArrivals('UN'))).value.length, 1);   // 用户：等 4 秒后用旧数据
  assert.equal((await timed(go.goArrivals('UN', { strict: true }))).error, 'timeout');
  await pass(16000); source = url => lines('S2', 6000);
  const r = await timed(go.goArrivals('UN', { strict: true }));
  assert.equal(r.ms, 6000); assert.equal(r.value[0].tripId, 'S2');
});
