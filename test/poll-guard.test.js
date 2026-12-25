// 前端轮询守卫：在 vm 里跑真的 public/app.js，DOM / Leaflet 用空壳，fetch 和计时器由测试手动推进（不靠真实时间）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { packVehicles } from '../server/vehicles-delta.js';

const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const settle = async () => { for (let i = 0; i < 30; i++) await null; await new Promise(r => setImmediate(r)); for (let i = 0; i < 30; i++) await null; };
// 什么属性都有、怎么调用都行的空壳；own 里的值优先
const shell = (own = {}) => new Proxy(function () {}, {
  get: (_, k) => k in own ? own[k] : k === Symbol.toPrimitive ? () => 0 : k === Symbol.iterator ? [][Symbol.iterator] : k === 'then' ? undefined : (own[k] = shell()),
  set: (_, k, v) => { own[k] = v; return true; },
  apply: () => shell(), construct: () => shell(),
});

async function boot() {
  const reqs = [], els = {}, onDoc = {}, timers = new Map();
  let now = 0, seq = 0, zoom = 10, west = 0;
  const addTimer = (fn, ms = 0, every = 0) => { timers.set(++seq, { fn, at: now + ms, every }); return seq; };
  const bounds = shell({ pad: () => bounds, contains: () => true, getWest: () => west, getSouth: () => 0, getEast: () => west + 1, getNorth: () => 1 });
  const mapOn = {};
  const map = shell({ on(ev, fn) { (mapOn[ev] ||= []).push(fn); return map; }, getZoom: () => zoom, getBounds: () => bounds, getCenter: () => ({ lat: 0, lng: 0 }) });
  map.setView = () => map;
  const el = () => shell({ hidden: true, textContent: '', innerHTML: '', dataset: {}, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} });
  const document = shell({ hidden: false, querySelector: s => els[s] ||= el(), querySelectorAll: () => [], addEventListener: (ev, fn) => { (onDoc[ev] ||= []).push(fn); } });
  const store = { 'favStops': '[{"agency":"ttc","id":"1","name":"a"}]', tab: '"favs"' };
  const fetch = (url, { signal, method = 'GET' } = {}) => new Promise((resolve, reject) => {
    const q = { url, method, signal, open: true };
    const end = f => v => { if (q.open) { q.open = false; f(v); } };
    q.ok = end(body => resolve({ ok: true, status: 200, json: async () => body }));
    q.headers = () => new Promise(() => resolve({ ok: true, status: 200, json: () => new Promise((_, no) => { signal?.addEventListener('abort', () => { q.open = false; no(signal.reason); }); }) }));
    q.fail = end(() => reject(vm.runInContext("new TypeError('Failed to fetch')", ctx)));
    signal?.addEventListener('abort', () => end(() => reject(signal.reason))());
    reqs.push(q);
  });
  const ctx = vm.createContext({
    console, URL, URLSearchParams, AbortController, fetch, document, navigator: {}, caches: shell(),
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
    location: { href: '', search: '', pathname: '/live' }, history: shell({ state: null }), performance: { now: () => now },
    matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, scrollTo() {},
    innerHeight: 800, innerWidth: 400, getComputedStyle: () => shell(),
    setTimeout: (fn, ms) => addTimer(fn, ms), clearTimeout: id => timers.delete(id), setInterval: (fn, ms) => addTimer(fn, ms, ms), clearInterval: id => timers.delete(id),
    L: shell({ map: () => map, Control: { extend: () => function () { return shell(); } } }),
  });
  ctx.window = ctx;
  vm.runInContext(source, ctx, { filename: 'public/app.js' });
  const open = part => reqs.filter(q => q.open && q.url.includes(part));
  const t = {
    reqs, els, open, vehicles: () => open('/api/vehicles'), started: () => reqs.filter(q => q.url.includes('/api/vehicles')).length,
    run: code => vm.runInContext(code, ctx), shown: () => vm.runInContext('lastVehicles.map(v => v.id).join()', ctx), banner: () => els['#banner']?.hidden === false,
    async pass(ms) { // 推进假时钟，按时间顺序触发到期的计时器
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        const [id, x] = next; now = x.at;
        if (x.every) x.at += x.every; else timers.delete(id);
        x.fn(); await settle();
      }
      now = end; await settle();
    },
    async view(z, w) { zoom = z; west = w; for (const f of mapOn.moveend) f(); await t.pass(300); },
    async show(hidden) { document.hidden = hidden; for (const f of onDoc.visibilitychange) f(); await settle(); },
  };
  await settle();
  open('/api/status')[0].ok({ agencies: [] });
  await settle();
  return t;
}
const veh = (...ids) => ({ now: 1, vehicles: ids.map(id => ({ agency: 'ttc', id, lat: 0, lon: 0, mode: 'bus', routeShort: '1', routeColor: '#000', textColor: '#fff' })) });

test('slow link: polls do not pile up, one vehicles request per view', async () => {
  const t = await boot();
  assert.equal(t.vehicles().length, 1);
  await t.pass(30000);   // 30 秒来回：期间过了一个 20 秒的刷新点
  assert.equal(t.vehicles().length, 1);
  assert.equal(t.open('/api/arrivals').length, 1);
  assert.equal(t.started(), 1);
  assert.equal(t.open('/api/status').filter(q => q.method === 'GET').length, 1);   // 跳过的那一轮只发一个小请求，用来探测断掉的连接
  t.vehicles()[0].ok(veh('a')); await settle();
  assert.equal(t.shown(), 'a');   // 30 秒的回应没有被超时砍掉
  await t.pass(10000);
  assert.equal(t.started(), 2);   // 之后照常刷新
});

test('a newer view cancels the older request; the late old answer is never drawn', async () => {
  const t = await boot();
  t.vehicles()[0].ok(veh('start')); await settle();
  await t.view(14, 1);
  const old = t.vehicles()[0];
  await t.view(14, 2);
  assert.equal(old.signal?.aborted, true);
  assert.equal(t.vehicles().length, 1);
  t.vehicles()[0].ok(veh('new')); await settle();
  old.ok(veh('old')); await settle();
  assert.equal(t.shown(), 'new');
});

test('a tick whose request was replaced by a map move follows the new request', async () => {
  const t = await boot();
  await t.view(14, 1);   // 取代第一轮的请求
  assert.equal(t.banner(), false);   // 主动取消不是断网
  await t.pass(19000);
  t.vehicles()[0].fail(); await settle();
  assert.equal(t.banner(), true);    // 新请求断网：这一轮照样报断网
});

test('switching every agency off drops the pending answer', async () => {
  const t = await boot();
  const old = t.vehicles()[0];
  t.run('enabled.clear(); loadVehicles()'); await settle();
  old.ok(veh('old')); await settle();
  assert.equal(t.shown(), '');
});

test('silent dead connection: timeout shows the banner, the 5 s retry recovers', async () => {
  const t = await boot();
  await t.pass(34000);
  assert.equal(t.banner(), false);
  await t.pass(1500);
  assert.equal(t.vehicles().length, 0);
  assert.equal(t.banner(), true);
  await t.pass(5000);
  assert.equal(t.vehicles().length, 1);
  t.vehicles()[0].ok(veh('back')); await settle();
  assert.equal(t.shown(), 'back');
  assert.equal(t.banner(), false);
});

test('a body that stops half way also times out', async () => {
  const t = await boot();
  await t.pass(30000);
  t.vehicles()[0].headers(); await settle();
  await t.pass(30000);
  assert.equal(t.banner(), false);   // 收到响应头后重新计时
  await t.pass(6000);
  assert.equal(t.banner(), true);
});

test('refused connection: banner at once, retry after 5 s', async () => {
  const t = await boot();
  t.vehicles()[0].fail(); await settle();
  assert.equal(t.banner(), true);
  await t.pass(5000);
  assert.equal(t.started(), 2);
});

test('returning to the tab starts a fresh round although old requests hang', async () => {
  const t = await boot();
  const old = t.vehicles()[0], oldFav = t.open('/api/arrivals')[0];
  await t.show(true); await t.pass(3000); await t.show(false);
  assert.equal(t.started(), 2);
  assert.ok(old.signal?.aborted && oldFav.signal?.aborted);
  assert.equal(t.vehicles().length, 1);
  assert.equal(t.banner(), false);
  t.vehicles()[0].ok(veh('fresh')); await settle();
  assert.equal(t.shown(), 'fresh');
});

test('a slow stop answer does not hold back the vehicles and is not asked twice', async () => {
  const t = await boot();
  t.vehicles()[0].ok(veh('a')); await settle();
  await t.pass(20000);
  assert.equal(t.started(), 2);
  assert.equal(t.open('/api/arrivals').length, 1);
});

test('user actions have no time limit and survive ticks and a return to the tab', async () => {
  const t = await boot();
  for (const u of ['/api/plan?x', '/api/geocode?q=x', '/api/stops/search?q=x']) t.run(`api('${u}').catch(() => {})`);
  t.run('favs.push({ agency: "ttc", id: "2" }); pushFavs().catch(() => {})');
  await t.pass(60000); await t.show(true); await t.show(false); await t.pass(60000);
  for (const u of ['/api/plan', '/api/geocode', '/api/stops/search', '/api/favs']) assert.equal(t.open(u).length, 1, u);
});

// 只发差别：since = 手上那份的编号。list、old 用 veh() 的写法
const delta = (id, old, ...ids) => ({ now: 1, id, parts: [packVehicles('ttc', old, veh(...ids).vehicles)] });
const since = q => new URL(q.url, 'http://x').searchParams.get('since');

test('deltas: the next request names the last answer that was drawn, whatever happened in between', async () => {
  const t = await boot();
  assert.equal(since(t.vehicles()[0]), '');
  t.vehicles()[0].ok(delta('A', [], 'a', 'b', 'c')); await settle();
  assert.equal(t.shown(), 'a,b,c');
  const have = veh('a', 'b', 'c').vehicles;
  await t.pass(20000);
  assert.equal(since(t.vehicles()[0]), 'A');
  t.vehicles()[0].fail(); await settle();                      // 丢了一次
  await t.pass(5000);
  assert.equal(since(t.vehicles()[0]), 'A');
  const late = t.vehicles()[0];
  await t.view(14, 1);                                         // 换视野，上一个请求作废
  assert.equal(since(t.vehicles()[0]), 'A');
  t.vehicles()[0].ok(delta('C', have, 'c', 'd', 'a')); await settle();
  late.ok(delta('B', have, 'b')); await settle();
  assert.equal(t.shown(), 'c,d,a');                            // b 离开了，d 是新的
  await t.pass(20000);
  assert.equal(since(t.vehicles()[0]), 'C');
  t.run('enabled.clear(); loadVehicles()'); await settle();
  assert.equal(t.shown(), '');
  t.run('enabled.add("ttc"); loadVehicles()'); await settle(); // 全关再打开：手上那份和编号还是一对
  t.vehicles()[0].ok(delta('D', veh('c', 'd', 'a').vehicles, 'a', 'e')); await settle();
  assert.equal(t.shown(), 'a,e');
});

test('older server without deltas: full answers keep working, also when it changes in between', async () => {
  const t = await boot();
  t.vehicles()[0].ok(veh('a', 'b')); await settle();
  assert.equal(t.shown(), 'a,b');
  await t.pass(20000);
  assert.equal(since(t.vehicles()[0]), '');
  t.vehicles()[0].ok(delta('A', [], 'c')); await settle();     // 服务器升级
  await t.pass(20000);
  assert.equal(since(t.vehicles()[0]), 'A');
  t.vehicles()[0].ok(veh('d')); await settle();                // 服务器退回旧版：忽略 since，给完整列表
  assert.equal(t.shown(), 'd');
  await t.pass(20000);
  assert.equal(since(t.vehicles()[0]), '');
});

test('an answer that cannot be rebuilt keeps the old map and asks for everything next time', async () => {
  const t = await boot();
  t.vehicles()[0].ok(delta('A', [], 'a')); await settle();
  await t.pass(20000);
  t.vehicles()[0].ok(delta('B', veh('x', 'y', 'z').vehicles, 'z')); await settle(); // 指向手上没有的车
  assert.equal(t.shown(), 'a');
  await t.pass(20000);
  assert.equal(since(t.vehicles()[0]), '');
  t.vehicles()[0].ok(delta('C', [], 'z')); await settle();
  assert.equal(t.shown(), 'z');
});
