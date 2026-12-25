// 静态文件：public/ 和 leaflet。内容、压缩结果、ETag 留在内存，不必每次请求都读盘再压缩；
// 每次请求只查一下文件的大小和修改时间，变了就重读（本地改文件不用重启）。
// 登录校验在调用之前做完（index.js）；304 也一样要先登录。
import { readFile, readdir, stat } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.ico': 'image/x-icon' };
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);

export async function createFiles(root) {
  const PUBLIC = path.join(root, 'public'), LEAFLET = path.join(root, 'node_modules/leaflet/dist');
  const DIRS = { '/leaflet/': LEAFLET, '/': PUBLIC };
  const SW = path.join(PUBLIC, 'sw.js');
  const mem = new Map(); // 路径 -> { stamp, raw, etag, gz }；只存磁盘上真有的文件

  async function load(file) {
    const st = await stat(file), stamp = `${st.mtimeMs}-${st.size}`;
    let f = mem.get(file);
    if (f?.stamp !== stamp) { const raw = await readFile(file); mem.set(file, f = { stamp, raw, etag: `W/"${sha(raw)}"`, gz: null }); }
    return f;
  }

  // 构建号 = 全部外壳文件的内容哈希。sw.js 靠它发现新版本，也靠响应头 x-build 认出「这个文件是同一个构建发的」
  let build = '', sw = null;
  async function refreshBuild() {
    const list = (await readdir(PUBLIC, { recursive: true, withFileTypes: true })).filter(d => d.isFile()).map(d => path.join(d.parentPath, d.name));
    const tags = await Promise.all([...list.sort(), path.join(LEAFLET, 'leaflet.js'), path.join(LEAFLET, 'leaflet.css')].map(async f => (await load(f)).etag));
    const next = sha(tags.join());
    if (next === build) return;
    const raw = Buffer.from((await load(SW)).raw.toString('utf8').replace('__BUILD__', next));
    sw = { raw, etag: `W/"${sha(raw)}"`, gz: null };
    build = next;
  }
  await refreshBuild();

  return async function serveFile(url, res) {
    for (const [prefix, dir] of Object.entries(DIRS)) {
      if (!url.pathname.startsWith(prefix)) continue;
      const rel = decodeURIComponent(url.pathname.slice(prefix.length)) || 'index.html';
      const file = path.join(dir, rel);
      if (file !== dir && !file.startsWith(dir + path.sep)) break;
      try {
        let f = await load(file);
        if (file === SW) { await refreshBuild(); f = sw; }
        const type = MIME[path.extname(file)] || 'application/octet-stream', text = /text|javascript|json/.test(type);
        // no-cache = 可以存，但每次用之前要拿 ETag 来问
        const headers = { 'content-type': type, 'cache-control': 'no-cache', etag: f.etag, 'x-build': build, ...(text ? { vary: 'accept-encoding' } : {}) };
        if ((res.req?.headers['if-none-match'] || '').includes(f.etag.slice(2))) { res.writeHead(304, headers); return res.end(); }
        let body = f.raw;
        if (text && body.length > 1024 && /\bgzip\b/.test(res.req?.headers['accept-encoding'] || '')) { headers['content-encoding'] = 'gzip'; body = f.gz ??= zlib.gzipSync(f.raw); }
        res.writeHead(200, headers);
        return res.end(body);
      } catch { /* try next */ }
    }
    res.writeHead(404); res.end('not found');
  };
}
