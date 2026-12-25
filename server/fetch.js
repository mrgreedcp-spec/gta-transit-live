import { createWriteStream } from 'node:fs';
import { rename } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const UA = 'gta-transit-live/0.1 (personal use)';

export async function fetchBuffer(url, timeoutMs = 15000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

// 用户请求等实时源的规则（realtime.js 和 go.js 共用）：
// 等待上限从这次请求发出时算起，几个人一起等也只等一份；源刚失败过，DEAD_MS 内不再等它，只在后台重试。
export const DEAD_MS = 60000;

// 最多等 ms 毫秒。p 先完成返回 true；没等到返回 false，p 继续在后台跑。
export async function waitFor(p, ms) {
  if (ms <= 0) return false;
  let timer;
  try { return await Promise.race([p.then(() => true), new Promise(r => { timer = setTimeout(r, ms, false); })]); }
  finally { clearTimeout(timer); }
}

// 流式下载到 dest.part，完成后改名，避免半截文件。
export async function downloadTo(url, dest, timeoutMs = 300000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': UA }, redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(dest + '.part'));
  await rename(dest + '.part', dest);
}

export function errMsg(e) {
  const c = e?.cause;
  return (c?.code || c?.message || e?.name === 'TimeoutError' && 'timeout' || e?.message || String(e)).toString();
}
