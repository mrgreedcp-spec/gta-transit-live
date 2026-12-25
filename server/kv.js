// 简单键值存储：配置了 Upstash（UPSTASH_REDIS_REST_URL/TOKEN）就用 Redis REST API；
// 否则用本地文件 data/kv.json（本地开发可用；Render 免费版重启会清空，所以云端应配置 Upstash）。
// 只存 JSON 值，不用复杂的 Redis 结构，命令数少，适合 Upstash 免费额度（50 万条/月）。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const URL_ = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const FILE = path.resolve(import.meta.dirname, '..', 'data', 'kv.json');

export const kvKind = URL_ && TOKEN ? 'upstash' : 'file';
export const kvPersistent = kvKind === 'upstash' || !process.env.RENDER;
const stats = { cmds: 0, errors: 0, lastError: null, day: '' };

async function redis(cmd) {
  const today = new Date().toISOString().slice(0, 10);
  if (stats.day !== today) { stats.day = today; stats.cmds = 0; }
  stats.cmds++;
  const r = await fetch(URL_, {
    method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { stats.errors++; stats.lastError = j.error || `HTTP ${r.status}`; throw new Error(`Upstash: ${stats.lastError}`); }
  return j.result;
}

// ---------- 文件后端 ----------
let mem = null, saveTimer = null, writing = Promise.resolve();
async function loadFile() {
  if (mem) return mem;
  try { mem = JSON.parse(await readFile(FILE, 'utf8')); } catch { mem = {}; }
  return mem;
}
async function writeNow() {
  await mkdir(path.dirname(FILE), { recursive: true });
  await writeFile(FILE, JSON.stringify(mem));
}
// 写盘排队执行：同一时间只有一次 writeFile，不会交错写坏文件
const queueWrite = () => { writing = writing.then(writeNow).catch(e => console.warn('[kv] 写入本地文件失败', e.message)); return writing; };
function saveFile() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; queueWrite(); }, 500);
}

const PREFIX = 'gta:';
export async function kvGet(key) {
  if (kvKind === 'upstash') { const v = await redis(['GET', PREFIX + key]); return v == null ? null : JSON.parse(v); }
  return (await loadFile())[key] ?? null;
}
// 批量读：每 50 个 key 一条 MGET，各批并行，返回值与 keys 一一对应，没有的 key 是 null。
// Upstash 免费版单次请求上限 10 MB；50 个账号 / 设备 key 通常不到 1 MB，写满字段也留有余量。
// 某一批失败时隔 300 毫秒只重试这一批一次；还失败就和 kvGet 一样抛错，由调用方决定何时重来。
const MGET_CHUNK = 50, MGET_RETRY_MS = 300;
export async function kvMGet(keys) {
  if (kvKind !== 'upstash') { const m = await loadFile(); return keys.map(k => m[k] ?? null); }
  const cmds = [];
  for (let i = 0; i < keys.length; i += MGET_CHUNK) cmds.push(['MGET', ...keys.slice(i, i + MGET_CHUNK).map(k => PREFIX + k)]);
  const parts = await Promise.all(cmds.map(c => redis(c).catch(async () => { await new Promise(r => setTimeout(r, MGET_RETRY_MS)); return redis(c); })));
  return parts.flat().map(v => (v == null ? null : JSON.parse(v)));
}
export async function kvSet(key, value) {
  if (kvKind === 'upstash') return redis(['SET', PREFIX + key, JSON.stringify(value)]);
  (await loadFile())[key] = value; saveFile();
}
export async function kvDel(key) {
  if (kvKind === 'upstash') return redis(['DEL', PREFIX + key]);
  delete (await loadFile())[key]; saveFile();
}
// 退出前把文件后端还没落盘的写入立刻写掉（Upstash 每次写都已完成，无需处理）
export async function kvFlush() {
  if (kvKind === 'upstash' || !mem) return;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; queueWrite(); }
  await writing;
}
export function kvStatus() { return { kind: kvKind, persistent: kvPersistent, cmdsToday: stats.cmds, errors: stats.errors, lastError: stats.lastError }; }
