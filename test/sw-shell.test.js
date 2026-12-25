// 外壳缓存（public/sw.js）：真文件 + 假的浏览器环境。不联网，不看时间。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import path from 'node:path';
import { readFile, access } from 'node:fs/promises';

const ROOT = path.resolve(import.meta.dirname, '..');
const source = await readFile(path.join(ROOT, 'public/sw.js'), 'utf8');
const indexHtml = await readFile(path.join(ROOT, 'public/index.html'), 'utf8');
const ORIGIN = 'https://gta.example';
const pathOf = u => { const x = new URL(typeof u === 'string' ? u : u.url, ORIGIN); return x.pathname + x.search; };

// 一个「浏览器」：缓存在多个版本的 worker 之间共用
function browser() {
  const store = new Map();
  const caches = {
    keys: async () => [...store.keys()], has: async k => store.has(k), delete: async k => store.delete(k),
    open: async k => { if (!store.has(k)) store.set(k, new Map()); const m = store.get(k);
      return { put: async (u, r) => { m.set(pathOf(u), await r.text()); }, match: async u => (m.has(pathOf(u)) ? new Response(m.get(pathOf(u))) : undefined) }; },
  };
  return { store, caches };
}
const file = (p, build) => new Response(p === '/live' ? indexHtml : `${p} of ${build}`, { headers: { 'x-build': build } });
function worker(b, build, serve = p => file(p.split('?')[0], build), timer = setTimeout) {
  const handlers = {}, asked = [], done = {};
  vm.runInNewContext(source.replace('__BUILD__', build), { URL, Response, Promise, setTimeout: timer, caches: b.caches, location: { origin: ORIGIN },
    self: { location: { origin: ORIGIN }, addEventListener: (n, f) => { handlers[n] = f; }, skipWaiting: async () => { done.skipped = true; }, clients: { claim: async () => {} } },
    fetch: async (u, o) => { asked.push(pathOf(u)); return serve(pathOf(u), o); } });
  const run = name => { let p; handlers[name]({ waitUntil(x) { p = x; } }); return p; };
  const request = (url, mode = 'navigate') => { let p; handlers.fetch({ request: { method: 'GET', url: ORIGIN + url, mode }, respondWith(x) { p = x; }, waitUntil() {} }); return p; };
  return { asked, done, install: () => run('install'), activate: () => run('activate'), request };
}
const installed = async (b, build, serve, timer) => { const w = worker(b, build, serve, timer); await w.install(); await w.activate(); w.asked.length = 0; return w; };
const refs = html => [...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css)(?:\?[^"]*)?)"/g)].map(m => m[1]);

test('打开地图不碰网络：页面和它引用的每个文件都来自同一份缓存', async () => {
  const w = await installed(browser(), 'aaa');
  for (const url of ['/live', '/live?stop=miway%3A0085', '/live?tab=favs']) {
    const html = await (await w.request(url)).text();
    assert.match(html, /<main id="map">/);
    assert.equal(refs(html).length, 6);
    for (const r of refs(html)) assert.equal(await (await w.request(r, 'no-cors')).text(), `${r.split('?')[0]} of aaa`);
  }
  assert.deepEqual(w.asked, []);
});

test('缺一个文件就不安装，旧版本和它的缓存原样保留', async () => {
  const b = browser(), old = await installed(b, 'aaa'), before = JSON.stringify([...b.store].map(([k, m]) => [k, [...m]]));
  const bad = {
    '断网': () => { throw new TypeError('Failed to fetch'); },
    '404': () => new Response('not found', { status: 404 }),
    '未登录': () => new Response('{"error":"login_required"}', { status: 401 }),
    '登录跳转': (p, r) => Object.defineProperty(r, 'redirected', { value: true }),
    '唤醒页（200）': () => new Response('<html>Service waking up</html>'),
    '另一个构建': p => file(p, 'ccc'),
  };
  for (const [name, reply] of Object.entries(bad)) for (const at of ['/live', '/app.js', '/icons/icon-192.png']) {
    const w = worker(b, 'bbb', p => { const q = p.split('?')[0]; return q === at ? reply(q, file(q, 'bbb')) : file(q, 'bbb'); });
    await assert.rejects(w.install(), undefined, `${name} ${at}`);
    assert.ok(!w.done.skipped);
    assert.equal(JSON.stringify([...b.store].map(([k, m]) => [k, [...m]])), before, `${name} ${at}`);
  }
  assert.match(await (await old.request('/live')).text(), /\/app\.js\?v=v\d+-aaa"/);
});

test('带对的头但不是地图页：也不收', async () => {
  const b = browser();
  await assert.rejects(worker(b, 'bbb', p => (p === '/live' ? new Response('<title>登录</title>', { headers: { 'x-build': 'bbb' } }) : file(p, 'bbb'))).install(), /not the map page/);
  assert.equal(b.store.size, 0);
});

test('写缓存写到一半失败：不留半份', async () => {
  const b = browser(), open = b.caches.open;
  b.caches.open = async k => { const c = await open(k); return { ...c, put: async (u, r) => { if (pathOf(u) === '/icons/icon-512.png') throw new Error('quota'); return c.put(u, r); } }; };
  await assert.rejects(worker(b, 'bbb').install(), /quota/);
  assert.equal(b.store.size, 0);
});

test('换版时旧页面还没取完文件：继续拿旧版的，不混进新版；再换一次才删', async () => {
  const b = browser(), a = await installed(b, 'aaa');
  const oldRefs = refs(await (await a.request('/live')).text());
  const n = await installed(b, 'bbb');   // 新 worker 接管了所有页面
  for (const r of oldRefs) assert.equal(await (await n.request(r, 'no-cors')).text(), `${r.split('?')[0]} of aaa`);
  const html = await (await n.request('/live')).text();
  for (const r of refs(html)) assert.equal(await (await n.request(r, 'no-cors')).text(), `${r.split('?')[0]} of bbb`);
  assert.deepEqual(n.asked, []);
  await installed(b, 'ccc');
  assert.deepEqual([...b.store.keys()].map(k => k.split('-').at(-1)), ['bbb', 'ccc']);
});

test('从网络打开的页面（没有版本参数）用网络的文件；没有缓存时地图页走网络', async () => {
  const w = worker(browser(), 'aaa');
  assert.equal(w.request('/app.js', 'no-cors'), undefined);
  assert.equal(await (await w.request('/live')).text(), indexHtml);
  assert.deepEqual(w.asked, ['/live']);
});

test('带 ref 的链接先问服务器：登录跳转照走，断网、超时、错误页都用缓存', async () => {
  let reply; const w = await installed(browser(), 'aaa', p => (p.includes('ref=') ? reply() : file(p, 'aaa')), f => { queueMicrotask(() => queueMicrotask(() => setImmediate(f))); });
  const redirect = { type: 'opaqueredirect' };
  reply = () => redirect;
  assert.equal(await w.request('/live?ref=xhs'), redirect);
  for (reply of [() => { throw new TypeError('offline'); }, () => new Promise(() => {}), () => new Response('waking', { status: 503 }), () => file('/live', 'bbb')])
    assert.match(await (await w.request('/live?ref=xhs')).text(), /\/app\.js\?v=v\d+-aaa"/);
  assert.deepEqual(w.asked, Array(5).fill('/live?ref=xhs'));
});

test('index.html 引用的本站脚本和样式都在 sw.js 的 CODE 里，清单里的文件都存在', async () => {
  const list = n => vm.runInNewContext(source.match(new RegExp(`const ${n} = (\\[[^\\]]*\\])`))[1]);
  assert.deepEqual(refs(indexHtml).sort(), [...list('CODE')].sort());
  for (const p of [...list('CODE'), ...list('PLAIN')]) await access(path.join(ROOT, p.startsWith('/leaflet/') ? 'node_modules/leaflet/dist' + p.slice(8) : 'public' + p));
});
