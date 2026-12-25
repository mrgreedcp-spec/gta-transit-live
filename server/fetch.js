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

// 提前刷新：前端每 20 秒轮询，数据只新鲜 15 秒，不提前拉的话一个人每次都要等机构。
// 用户请求后 AHEAD_MS 在后台刷新一次，下次轮询直接命中。只有用户请求能定时，定时器自己不再定时：人走了最多多拉一轮。
// 这样的刷新还没完成时，先给不超过 SOFT_MS 的旧数据；没排提前刷新的（隔了很久再来）照常等新数据。
export const AHEAD_MS = 17000, SOFT_MS = 22000;
// 定时拉的比本该触发它的那次轮询早 3 秒，对用户请求也就多算 3 秒新鲜，否则别的用户会因此多拉一次。
export const EARLY_MS = 3000;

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
