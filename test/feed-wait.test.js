// 实时源挂住或报错时，用户请求不能一次次重新等；源正常时，每 20 秒的轮询要直接命中。假 fetch + 假时钟，不真的等。
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
const callsTo = a => calls.filter(c => c[1].startsWith(`http://${a.id}/`)).length;   // 别的测试排好的刷新也会进 calls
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
  assert.equal(callsTo(a), 1);
});

test('502：下一次轮询先用旧数据，不等；恢复后下一次就是新数据', async () => {
  const a = agency('bad'); source = () => feedAt(100, 300);
  assert.equal((await timed(getFeed(a, 'vehicles'))).value.feedTs, 100);
  source = () => 502; await pass(20000);
  assert.equal((await timed(getFeed(a, 'vehicles'))).value.error, 'HTTP 502');
  source = () => feedAt(200, 300); await pass(20000);
  const back = await timed(getFeed(a, 'vehicles'));   // 提前刷新已经在后台拿到了新数据
  assert.equal(back.ms, 0); assert.equal(back.value.feedTs, 200); assert.equal(back.value.error, null);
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
  assert.equal(r.value.feedTs, 400); assert.equal(r.ms, 6000); assert.equal(callsTo(a), 2);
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

for (const [name, bad] of [['挂住', 'hang'], ['502', 502]]) {
  test(`GO ${name}：一直用上次的数据，满 60 秒后一直报错，中间不来回跳`, async () => {
    const go = await freshGo(); source = okGo;
    const t0 = Date.now(); await timed(go.goVehicles(null));
    source = () => bad; const seen = [];
    for (let k = 1; k <= 8; k++) {
      await pass(t0 + k * 20000 - Date.now());
      const r = await timed(go.goVehicles(null));
      assert.equal(r.ms, 0, `第 ${k} 次`);   // 挂住的是后台那次刷新，用户不等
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
  assert.ok(seen.length >= 2, '恢复得太晚'); assert.ok(seen.every(x => /^T1,B1 (300|0)$/.test(x)), seen.join());
  assert.equal((await timed(go.goArrivals('UN', { maxWaitMs: 5000 }))).value.length, 1);
});

test('GO 只有巴士坏：列车照常刷新，别的站照常等，巴士不再让人等', async () => {
  const go = await freshGo(); let k = 0;
  source = url => (url.includes('/Buses/') ? 'hang' : url.includes('/Trains/') ? glance('T' + k) : lines('S1'));
  assert.equal((await timed(go.goVehicles(null))).ms, 4000);
  for (k = 1; k < 8; k++) {
    await pass(20000);
    const r = await timed(go.goVehicles(null));
    assert.equal(r.ms, 0, `第 ${k + 1} 次`); assert.deepEqual(labels(r), ['T' + k]);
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
  await timed(go.goArrivals('UN')); await pass(16000);
  source = () => 'hang';
  assert.equal((await timed(go.goArrivals('UN'))).value.length, 1);   // 用户：用旧数据
  assert.equal((await timed(go.goArrivals('UN', { strict: true }))).error, 'timeout');
  await pass(16000); source = url => lines('S2', 6000);
  const r = await timed(go.goArrivals('UN', { strict: true }));
  assert.equal(r.ms, 6000); assert.equal(r.value[0].tripId, 'S2');
});

// ---------- 提前刷新 ----------
const stamped = ms => { const r = feedAt(0, ms); Object.defineProperty(r, 'body', { get: () => feedAt(Date.now() / 1000).body }); return r; };   // feedTs = 数据到达的时刻（秒）
const skip = ms => pass(ms, 500);   // 长时间走粗一点的步子
const ageOf = r => Date.now() / 1000 - r.value.feedTs;

for (const gap of [19000, 20000, 25000]) {
  test(`一个人每 ${gap / 1000} 秒轮询：第一次之后都不等，每次轮询只拉一次；人走后只多一次`, async () => {
    const a = agency('one' + gap); source = () => stamped(800);
    assert.equal((await timed(getFeed(a, 'vehicles'))).ms, 800);
    await skip(gap - 800);
    for (let i = 1; i < 6; i++) {
      const r = await timed(getFeed(a, 'vehicles'));
      assert.equal(r.ms, 0, `第 ${i + 1} 次`); assert.ok(ageOf(r) <= gap / 1000 - 17, `数据 ${ageOf(r)} 秒`);
      assert.equal(callsTo(a), i + 1);
      await skip(gap);
    }
    assert.equal(callsTo(a), 7);
    await pass(300000, 1000);
    assert.equal(callsTo(a), 7);   // 定时器没有自己接着定
  });
}

test('隔 40 秒才来：照常等新数据，不给旧的', async () => {
  const a = agency('gap40'); source = () => stamped(2000);
  for (let i = 0; i < 4; i++) { const r = await timed(getFeed(a, 'vehicles')); assert.equal(r.ms, 2000); assert.ok(ageOf(r) < 1); await skip(38000); }
});

test('刷新还没回来时轮询：不等，数据不超过 22 秒', async () => {
  const a = agency('slow'); source = () => stamped(4000);
  await timed(getFeed(a, 'vehicles')); await skip(16000);
  for (let i = 0; i < 6; i++) { const r = await timed(getFeed(a, 'vehicles')); assert.equal(r.ms, 0); assert.ok(ageOf(r) <= 22, `数据 ${ageOf(r)} 秒`); await skip(20000); }
});

for (const users of [2, 5, 50]) {
  test(`${users} 个人在不同时刻轮询：请求不比原来多，都不等，数据不超过 22 秒`, async () => {
    const a = agency('many' + users); source = () => stamped(500);
    const at = Array.from({ length: users }, (_, i) => Math.round(i * 7919 % 20000 / 500) * 500);   // 固定的、散开的时刻
    const polls = at.flatMap(x => Array.from({ length: 8 }, (_, k) => x + k * 20000)).sort((x, y) => x - y);
    let before = 0, done = -Infinity;   // 原来的规则：过了 15 秒才由下一个请求去拉
    for (const p of polls) if (p >= done && p - done >= 15000) { before++; done = p + 500; }
    const t0 = Date.now();
    for (const [i, p] of polls.entries()) {
      await skip(t0 + p - Date.now());
      const q = timed(getFeed(a, 'vehicles')), r = p < 500 ? null : await q;
      if (r && i) { assert.equal(r.ms, 0, `${p} 毫秒`); assert.ok(ageOf(r) <= 22, `数据 ${ageOf(r)} 秒`); }
    }
    assert.ok(callsTo(a) <= before, `${callsTo(a)} 次，原来 ${before} 次`);
    const n = callsTo(a); await pass(300000, 1000);
    assert.ok(callsTo(a) <= n + 1);
  });
}

test('strict（推送）：不排刷新，也不用超过 15 秒的数据', async () => {
  const a = agency('pushahead'); source = () => stamped(300);
  await timed(getFeed(a, 'tripUpdates', 8000, { strict: true })); await pass(300000, 1000);
  assert.equal(callsTo(a), 1);
  await timed(getFeed(a, 'tripUpdates')); await skip(33000);   // 17 秒时自动刷新过，现在这份 16 秒
  assert.equal(callsTo(a), 3);
  const r = await timed(getFeed(a, 'tripUpdates', 8000, { strict: true }));
  assert.equal(r.ms, 300); assert.ok(ageOf(r) < 1);
});

for (const [name, bad] of [['挂住', 'hang'], ['502', 502]]) {
  test(`源${name}：提前刷新不会让请求变密`, async () => {
    const a = agency('dead' + bad); source = () => bad;
    for (let i = 0; i < 8; i++) { await timed(getFeed(a, 'vehicles')); await skip(20000); }
    const mine = calls.filter(c => c[1] === a.vehiclesUrl).map(c => c[0]);
    for (let i = 1; i < mine.length; i++) assert.ok(mine[i] - mine[i - 1] >= (bad === 'hang' ? 27000 : 15000));   // 失败后至少 15 秒；挂住要先等满 12 秒
    const n = mine.length; await pass(300000, 1000); assert.ok(callsTo(a) <= n + 1);
  });
}

test('GO：列车和巴士提前刷新；30 个收藏站只给 3 个站提前刷新，人走后不再请求', async () => {
  const go = await freshGo(); source = okGo; calls = [];
  const goCalls = () => calls.filter(c => c[1].includes('openmetrolinx')).length;
  const look = async n => { const list = await timed(go.goVehicles(null)); return [list.ms, (await timed(Promise.all(Array.from({ length: n }, (_, i) => go.goArrivals('F' + i))))).ms]; };
  assert.deepEqual(await look(30), [300, 300]); assert.equal(goCalls(), 32);
  await skip(19500); assert.equal(goCalls(), 32 + 5);
  assert.deepEqual(await look(3), [0, 0]); assert.equal(goCalls(), 32 + 5);
  await pass(300000, 1000); assert.equal(goCalls(), 32 + 5 + 5);
});

test('GO：推送、出发表、公告、票价都不排提前刷新', async () => {
  const go = await freshGo(); source = url => ({ ms: 0, body: {} }); calls = [];
  await timed(go.goArrivals('UN', { strict: true })); await timed(go.goUnionDepartures()); await timed(go.goAlerts()); await timed(go.goFares('UN', 'OA'));
  await skip(120000);
  assert.equal(calls.filter(c => c[1].includes('openmetrolinx')).length, 4);
});

test('排好的刷新不拦着进程退出', () => {
  const code = `globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) });
    const { getFeed } = await import('./server/realtime.js'), { goVehicles } = await import('./server/go.js');
    const s = await getFeed({ id: 'x', enabled: true, vehiclesUrl: 'http://x' }, 'vehicles'); await goVehicles(null); console.log(!!s.timer);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: import.meta.dirname + '/..', env: { ...process.env, GO_API_KEY: 'test' }, timeout: 16000, encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'true'); assert.equal(r.status, 0, '进程没有自己退出');
});
