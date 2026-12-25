// 外壳缓存：缓存优先，打开时不等网络。一个构建一份缓存，全部文件齐了才启用，缺一个就继续用旧的。
// 只管地图页和它的文件；/api/、登录页、公开指南和跨域（地图瓦片）不处理。
// 改了前端文件就把 VERSION 加 1（反馈里带这个版本号）。
const VERSION = 'v25';
const BUILD = '__BUILD__'; // 服务器发出本文件时填：全部外壳文件的内容哈希。忘了加 VERSION，浏览器也会发现更新
const TAG = `${VERSION}-${BUILD}`, PRE = 'gta-shell-', CACHE = PRE + TAG;
const PAGE = '/live';
// 缓存的地图页把这些网址改成 /app.js?v=TAG：换版时正在打开的页面，仍从它自己那份缓存取文件，新旧不混
const CODE = ['/app.js', '/plan.js', '/push.js', '/style.css', '/leaflet/leaflet.js', '/leaflet/leaflet.css'];
const PLAIN = ['/manifest.webmanifest',
  '/leaflet/images/marker-icon.png', '/leaflet/images/marker-icon-2x.png', '/leaflet/images/marker-shadow.png',
  '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png',
];

// 只收本站这个构建发出的文件。登录跳转、401、错误页、托管商的「唤醒中」页（可能是 200）都没有这个头
async function get(path) {
  const r = await fetch(path, { cache: 'no-cache' }); // 带 ETag 去问：页面刚下载过的文件只回 304
  if (!r.ok || r.redirected || r.headers.get('x-build') !== BUILD) throw new Error('shell: ' + path);
  return r;
}
async function getPage() {
  let html = await (await get(PAGE)).text();
  for (const p of CODE) {
    if (!html.includes(`"${p}"`)) throw new Error('shell: not the map page'); // 只有地图页会引用全部这些文件
    html = html.replace(`"${p}"`, `"${p}?v=${TAG}"`);
  }
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}
async function fill() {
  const files = await Promise.all([
    getPage().then(r => [PAGE, r]),
    ...CODE.map(async p => [`${p}?v=${TAG}`, await get(p)]),
    ...PLAIN.map(async p => [p, await get(p)]),
  ]);
  const c = await caches.open(CACHE);
  try { await Promise.all(files.map(([key, r]) => c.put(key, r))); }
  catch (e) { await caches.delete(CACHE); throw e; } // 下到一半断了、空间不够：不留半份
}
const cached = async (tag, key) => {
  try { return await caches.has(PRE + tag) ? await (await caches.open(PRE + tag)).match(key) : undefined; } catch { return undefined; }
};

self.addEventListener('install', e => { e.waitUntil(fill().then(() => self.skipWaiting())); });

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const old = (await caches.keys()).filter(k => k.startsWith(PRE) && k !== CACHE);
    await Promise.all(old.slice(0, -1).map(k => caches.delete(k))); // 留上一份：正在打开的旧页面可能还没取完
    await self.clients.claim();
  })());
});

async function openPage(e, url) {
  const hit = await cached(TAG, PAGE);
  if (!hit) return fetch(e.request);
  if (!url.searchParams.has('ref')) return hit;
  // 带渠道来源的链接：先让服务器记下来源（没登录就照它的跳转去登录页），3 秒没回就用缓存
  const net = fetch(e.request).catch(() => null);
  e.waitUntil(net);
  const r = await Promise.race([net, new Promise(ok => setTimeout(ok, 3000))]);
  return r?.type === 'opaqueredirect' ? r : hit;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url), p = url.pathname;
  // Cache only the live app's shell. Guide HTML, Next assets/RSC, auth and API
  // responses stay on the network; a stale public page must never replace a map.
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (p === PAGE) { if (req.mode === 'navigate') e.respondWith(openPage(e, url)); return; }
  const tag = CODE.includes(p) ? url.searchParams.get('v') : PLAIN.includes(p) ? TAG : null;
  if (!tag) return; // 没带 v 的代码文件属于直接从网络打开的页面，也走网络
  e.respondWith(cached(tag, CODE.includes(p) ? `${p}?v=${tag}` : p).then(hit => hit || fetch(req)));
});

// ---------- 推送通知 ----------
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'GTA 公交实时', {
    body: d.body || '', tag: d.tag, renotify: true,
    icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: d.url || '/live' },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || '/live', self.location.origin);
  // Old notifications and generic reminders used '/'. Keep them in the live
  // app after the SEO homepage takes that URL; preserve any stop/tab query.
  if (target.origin === self.location.origin && target.pathname === '/') target.pathname = '/live';
  const url = target.href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) if (new URL(w.url).origin === self.location.origin) { await w.focus(); return w.navigate(url); }
    return self.clients.openWindow(url);
  })());
});
