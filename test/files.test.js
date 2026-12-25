// 静态文件（server/files.js）：内容和原来逐字节一致，内存缓存、ETag、构建号
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import zlib from 'node:zlib';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { createFiles } from '../server/files.js';

let root, serve;
const put = (p, s) => writeFile(path.join(root, p), s);
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'gta-files-'));
  for (const d of ['public/icons', 'node_modules/leaflet/dist', 'data']) await mkdir(path.join(root, d), { recursive: true });
  await put('public/index.html', '<main id="map">'); await put('public/app.js', 'let a = 1; // 中文\n'.repeat(200));
  await put('public/sw.js', "const VERSION = 'v1', BUILD = '__BUILD__';"); await put('public/icons/icon-192.png', Buffer.alloc(3000, 7));
  await put('node_modules/leaflet/dist/leaflet.js', 'L'); await put('node_modules/leaflet/dist/leaflet.css', '.l{}'); await put('data/secret.txt', 'secret');
  serve = await createFiles(root);
});
after(() => rm(root, { recursive: true, force: true }));
async function get(p, headers = {}, s = serve) {
  const res = { req: { headers }, headers: {}, writeHead(c, h = {}) { this.code = c; this.headers = h; }, end(b) { this.body = b; } };
  await s(new URL(p, 'http://localhost'), res);
  return res;
}
const GZ = { 'accept-encoding': 'gzip, br' };

test('内容、类型、压缩与直接读文件一致；第二次请求不再读盘和压缩', async () => {
  const raw = await readFile(path.join(root, 'public/app.js'));
  const a = await get('/app.js', GZ), b = await get('/app.js', GZ);
  assert.equal(a.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(a.headers['content-encoding'], 'gzip');
  assert.deepEqual(a.body, zlib.gzipSync(raw));
  assert.equal(a.body, b.body);   // 同一个 Buffer
  const plain = await get('/app.js');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.deepEqual(plain.body, raw);
  const png = await get('/icons/icon-192.png', GZ);
  assert.equal(png.headers['content-encoding'], undefined);
  assert.equal(png.body.length, 3000);
  assert.equal((await get('/leaflet/leaflet.js')).body.toString(), 'L');
});

test('ETag 对上回 304，不带正文；对不上回全文', async () => {
  const { headers: { etag } } = await get('/app.js', GZ);
  for (const v of [etag, `"x", ${etag}`, etag.slice(2)]) {
    const r = await get('/app.js', { ...GZ, 'if-none-match': v });
    assert.equal(r.code, 304); assert.equal(r.body, undefined); assert.ok(r.headers['x-build']);
  }
  assert.equal((await get('/app.js', { 'if-none-match': 'W/"0000000000000000"' })).code, 200);
});

test('改了任何外壳文件（没加 VERSION）：内容、ETag、sw.js 和构建号都跟着变；没改就不变', async () => {
  const sw1 = await get('/sw.js'), app1 = await get('/app.js');
  assert.equal(sw1.body.toString(), `const VERSION = 'v1', BUILD = '${sw1.headers['x-build']}';`);
  assert.equal((await get('/sw.js', { 'if-none-match': sw1.headers.etag })).code, 304);
  assert.equal((await get('/sw.js', {}, await createFiles(root))).headers.etag, sw1.headers.etag);   // 重启后一样
  await put('public/app.js', 'let a = 22;');
  const sw2 = await get('/sw.js', { 'if-none-match': sw1.headers.etag }), app2 = await get('/app.js');
  assert.equal(sw2.code, 200);
  assert.notEqual(sw2.headers['x-build'], sw1.headers['x-build']);
  assert.match(sw2.body.toString(), new RegExp(sw2.headers['x-build']));
  assert.equal(app2.body.toString(), 'let a = 22;');
  assert.notEqual(app2.headers.etag, app1.headers.etag);
  assert.equal(app2.headers['x-build'], sw2.headers['x-build']);
});

test('不存在、目录、跳出目录：404，没有 x-build', async () => {
  for (const p of ['/nope.js', '/icons', '/leaflet/nope.js', '/..%2fdata%2fsecret.txt', '/leaflet/..%2f..%2f..%2fdata%2fsecret.txt']) {
    const r = await get(p);
    assert.equal(r.code, 404, p); assert.equal(r.headers['x-build'], undefined);
  }
});
