#!/usr/bin/env node
/*
 * psm-cli.js — psm 自包含运行时（单文件产物）。
 *
 * 由 skills/psm/scripts/build-runtime.mjs 生成。
 * 重新生成：node scripts/build-runtime.mjs
 * 一致性校验（不写文件）：node scripts/build-runtime.mjs --check
 *
 * 运行要求：Node 22+。无第三方依赖；不访问网络；只监听 127.0.0.1。
 * 本文件包含全部业务命令与 preview，不依赖相邻源码、旧查看器产物或技能文档。
 *
 * 用法：
 *   node psm-cli.js <command> [options]
 *   node .psm/psm-cli.js <command> [options]
 *   node psm-cli.js preview [--port N] [--no-open]
 *
 * 记忆库位置（单槽选址，4.0.0）：显式 --project-root > 运行时所在项目的库
 * 目录（.psm/）绑定 > 当前工作目录。
 */
'use strict';

(async () => {
const [fs, path, crypto, http] = await Promise.all([
  import('node:fs').then((m) => m.default || m),
  import('node:path').then((m) => m.default || m),
  import('node:crypto').then((m) => m.default || m),
  import('node:http').then((m) => m.default || m),
]);

const storeFactory = (deps) => {
/**
 * Shared store core for psm.
 *
 * memory.mjs (CLI) and the view-memoery.js builder both consume this module so
 * parsing, validation and serialization never drift between the two writers.
 * The module carries no process or network behaviour; callers inject the
 * project root and perform I/O themselves.
 */

const TYPES = new Set(['experience', 'pitfall', 'decision', 'constraint', 'fact']);
const STATUS = new Set(['active', 'review', 'disabled']);
const TYPE_LABEL = { experience: '经验', pitfall: '避坑', decision: '决策', constraint: '约束', fact: '事实' };
const RECORD_KEYS = ['id', 'type', 'status', 'positive', 'negative', 'created_at', 'last_scored_at'];
const STORE_KEYS = ['version', 'next_id', 'group_dimension'];
const GROUP_KEYS = ['id', 'scope'];

function escapeXml(value) { return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function unescapeXml(value) { return value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'); }

// The format is XML-like, not XML. This deliberately rejects all XML features.
function parseElement(line, name, required) {
  const wrapped = line.trim().match(/^<!--\s*(<[^>]*>)\s*-->$/);
  if (!wrapped) return null;
  const text = wrapped[1];
  if (/<!|<\/|^<[\w-]+:/.test(text)) throw Error('不支持 DOCTYPE、CDATA、命名空间或嵌套 XML');
  const match = text.match(new RegExp(`^<${name}(?:\\s+([^>]*?))?\\s*/>$`));
  if (!match) return null;
  const attrs = {};
  const source = match[1] || '';
  const re = /([A-Za-z_][\w-]*)="((?:[^"<&]|&(amp|quot|lt|gt);)*)"\s*/g;
  let end = 0; let item;
  while ((item = re.exec(source))) {
    if (item.index !== end) throw Error(`畸形属性或未加引号属性: ${source}`);
    if (!required.includes(item[1]) || Object.hasOwn(attrs, item[1])) throw Error(`未知或重复属性: ${item[1]}`);
    attrs[item[1]] = unescapeXml(item[2]); end = re.lastIndex;
  }
  if (end !== source.length) throw Error(`畸形 XML-like 标签: ${text}`);
  for (const key of required) if (!Object.hasOwn(attrs, key)) throw Error(`缺少必需属性: ${key}`);
  return attrs;
}

function isHeading(line) { return /^##\s+\S/.test(line); }
function validTime(value, empty = false) { return (empty && value === '') || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value); }
// Legacy examples use four digits (0001). Above four digits no leading zero is canonical.
function canonicalId(value) { return /^(?:\d{4}|[1-9]\d{4,})$/.test(value); }
function issue(kind, message, extra = {}) { return { kind, message, ...extra }; }

function parseStore(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const errors = []; const records = []; const groups = []; const legacy = [];
  let store; try { store = parseElement(lines[0] || '', 'psm-store', STORE_KEYS); } catch (e) { errors.push(issue('store', e.message, { line: 1, impact: 'fatal' })); }
  if (!store) errors.push(issue('store', '首行必须是完整 psm-store', { line: 1, impact: 'fatal' }));
  if (/<\s*!DOCTYPE|<!\[CDATA\[|<[\w-]+:/i.test(text)) errors.push(issue('store', '任意位置禁止 DOCTYPE、CDATA 与 XML namespace', { impact: 'fatal' }));
  let activeGroup = null;
  for (let i = 1; i < lines.length;) {
    const line = lines[i];
    let recordTag; let groupTag;
    try { recordTag = parseElement(line, 'psm', RECORD_KEYS); groupTag = parseElement(line, 'psm-group', GROUP_KEYS); } catch (e) { errors.push(issue('record', e.message, { line: i + 1, impact: 'isolated' })); legacy.push(line); i++; continue; }
    if (isHeading(line)) {
      let next = null; try { next = parseElement(lines[i + 1] || '', 'psm-group', GROUP_KEYS); } catch (e) { errors.push(issue('group', e.message, { line: i + 2, impact: 'fatal' })); }
      if (next) { activeGroup = { ...next, title: line.replace(/^##\s+/, '').trim() }; groups.push(activeGroup); i += 2; continue; }
      // A Markdown heading without a valid immediate group marker belongs to the record body.
    }
    if (groupTag) { errors.push(issue('group', 'psm-group 必须紧跟 ## 标题', { line: i + 1, impact: 'fatal' })); i++; continue; }
    if (recordTag) {
      const start = i++; const body = [];
      while (i < lines.length) {
        let nextRecord;
        try { nextRecord = parseElement(lines[i], 'psm', RECORD_KEYS); } catch { nextRecord = null; }
        // A heading closes the body only when it introduces a group marker on
        // the immediately following line (the canonical serialized layout).
        // Headings without one stay part of the record body.
        let closes = false;
        if (isHeading(lines[i])) {
          try { closes = !!parseElement(lines[i + 1] || '', 'psm-group', GROUP_KEYS); } catch { closes = false; }
        }
        if (nextRecord || closes || lines[i].trim().startsWith('<!-- <')) break;
        body.push(lines[i++]);
      }
      const record = { ...recordTag, positive: Number(recordTag.positive), negative: Number(recordTag.negative), content: body.join('\n').trim(), group: activeGroup?.id || null, line: start + 1 };
      const invalid = !canonicalId(record.id) || !TYPES.has(record.type) || !STATUS.has(record.status) || !Number.isSafeInteger(record.positive) || record.positive < 0 || !Number.isSafeInteger(record.negative) || record.negative < 0 || !validTime(record.created_at) || !validTime(record.last_scored_at, true) || !record.content;
      if (invalid) errors.push(issue('record', `记录 ${record.id || '?'} 的固定字段或正文非法`, { line: record.line, id: record.id, impact: 'isolated' }));
      records.push(record); continue;
    }
    if (line.trim().startsWith('<!-- <')) { errors.push(issue('record', '未知或畸形 XML-like 元素', { line: i + 1, impact: 'isolated' })); legacy.push(line); i++; continue; }
    if (line.trim()) legacy.push(line);
    i++;
  }
  const ids = new Set();
  for (const record of records) { const numeric = /^\d+$/.test(record.id) ? BigInt(record.id).toString() : record.id; if (ids.has(numeric)) errors.push(issue('store', `重复 ID 数值: ${record.id}`, { id: record.id, impact: 'fatal' })); ids.add(numeric); }
  for (const group of groups) if (!/^[a-z0-9][a-z0-9-]*$/.test(group.id) || !group.scope || !group.title) errors.push(issue('group', `非法分组: ${group.id}`, { impact: 'fatal' }));
  return { store, groups, records, legacy, opaque: legacy.length > 0, errors };
}

function validateModel(model) {
  const errors = [...model.errors];
  if (!model.store) return errors;
  if (model.store.version !== '1') errors.push(issue('store', `不支持 memory 格式版本: ${model.store.version}`, { impact: 'fatal' }));
  if (!canonicalId(model.store.next_id)) errors.push(issue('store', 'next_id 必须使用四位最小 canonical 十进制表示', { impact: 'fatal' }));
  const ids = model.records.map((r) => r.id).filter(canonicalId);
  const next = canonicalId(model.store.next_id) ? BigInt(model.store.next_id) : null;
  if (next !== null && ids.some((id) => next <= BigInt(id))) errors.push(issue('store', 'next_id 必须严格高于所有已分配 ID', { impact: 'fatal' }));
  const groupIds = new Set();
  for (const group of model.groups) { if (groupIds.has(group.id)) errors.push(issue('group', `重复分组 ID: ${group.id}`, { impact: 'fatal' })); groupIds.add(group.id); }
  for (const record of model.records) if (record.group && !groupIds.has(record.group)) errors.push(issue('group', `记录 ${record.id} 引用未知分组`, { id: record.id, impact: 'fatal' }));
  return errors;
}

// A model containing un-migrated opaque text must never be re-serialized:
// writing would silently drop that content.
function writeErrors(model) {
  const errors = validateModel(model);
  if (model.opaque) errors.push(issue('legacy', '活动 memory.md 含未结构化内容；拒绝写入以原样保留', { impact: 'fatal' }));
  return errors;
}

function attributes(item, keys) { return keys.map((key) => `${key}="${escapeXml(item[key] ?? '')}"`).join(' '); }

function serialize(model) {
  let out = `<!-- <psm-store ${attributes(model.store, STORE_KEYS)} /> -->\n`;
  const emit = (record) => { out += `<!-- <psm ${attributes(record, RECORD_KEYS)} /> -->\n${record.content}\n\n`; };
  for (const record of model.records.filter((x) => !x.group)) emit(record);
  for (const group of model.groups) { out += `## ${group.title}\n<!-- <psm-group ${attributes(group, GROUP_KEYS)} /> -->\n\n`; for (const record of model.records.filter((x) => x.group === group.id)) emit(record); }
  return out;
}

/**
 * Guard for viewer/host-supplied record edits. Content that would manufacture
 * structural markers (psm tags, store tags, group tags) breaks every other
 * record on re-serialization, so it is rejected before any write is planned.
 * New content additionally goes through the single-line contract; unchanged
 * bodies are exempted by the caller (patchRecord) before reaching here.
 */
function editGuard({ content, type, status }) {
  const errors = [];
  if (typeof content !== 'string' || !content.trim()) errors.push('正文必须是非空字符串');
  else if (/<!--\s*<\/?\s*(psm|psm-store|psm-group)[\s/>]/.test(content)) errors.push('正文不得包含 psm 结构标记');
  if (!TYPES.has(type)) errors.push(`非法类型: ${type}`);
  if (!STATUS.has(status)) errors.push(`非法状态: ${status}`);
  return errors;
}

/**
 * Deterministic single-line body contract for newly written content.
 *
 * Applies to every entry point that supplies NEW record text (CLI add/update/
 * merge, MemorySession auto-save, viewer PATCH). Historical
 * multiline records stay readable; they are only re-checked when their content
 * actually changes. The contract covers structural constraints only — meaning,
 * voice and one-fact-per-sentence remain host responsibilities, not CLI claims.
 *
 * Stripping rule: surrounding whitespace including a single trailing newline
 * of a text file is removed first; any interior line break (LF, CRLF, CR,
 * U+2028, U+2029) is then rejected. Headings, list markers and code fences at
 * the start are rejected because they are multiline Markdown templates, not
 * single-line conclusions.
 */
function contentContractErrors(content) {
  if (typeof content !== 'string') return ['正文必须是字符串'];
  const text = content.trim();
  if (!text) return ['正文必须是非空字符串'];
  if (/[\r\n\u2028\u2029]/.test(text)) return ['新正文必须单行：去除首尾空白后不得含内部换行（含 CRLF 与 Unicode 行/段分隔符）'];
  if (/<!--\s*<\/?\s*(psm|psm-store|psm-group)[\s/>]/.test(text)) return ['正文不得包含 psm 结构标记'];
  if (/^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|```|~~~)/.test(text)) return ['新正文不得以 Markdown 标题、列表或代码围栏开头（单行存储要求）'];
  return [];
}

/** Shared single-line gate: throws with the deterministic reasons on failure. */
function assertContentContract(content) {
  const errors = contentContractErrors(content);
  if (errors.length) throw Error(`PSM_CONTRACT: 新正文不符合单行契约 — ${errors.join('；')}`);
}

/** Canonical timestamp shared by CLI and viewer (UTC, second precision). */
function timestamp() { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); }

/**
 * Rule-based freshness estimate (mirror of memory-retrieval.mjs). It is an
 * estimate, not a verification verdict; the viewer labels it as such.
 * `nowMs` is injectable so tests can pin the clock.
 */
function ruleFreshness(record, nowMs) {
  if (record.type === 'decision' || record.type === 'constraint') return 1;
  const date = record.last_scored_at || record.created_at;
  const at = Date.parse(String(date || ''));
  if (!Number.isFinite(at)) return 0.5;
  const ageDays = Math.max(0, (nowMs - at) / 86400000);
  const halfLife = record.type === 'fact' ? 45 : 90;
  return Math.max(0, Math.min(1, Math.exp(-Math.LN2 * ageDays / halfLife)));
}

  return { TYPES, STATUS, TYPE_LABEL, RECORD_KEYS, STORE_KEYS, GROUP_KEYS, escapeXml, unescapeXml, parseElement, canonicalId, issue, parseStore, validateModel, writeErrors, serialize, editGuard, contentContractErrors, assertContentContract, timestamp, ruleFreshness };
};

const lockFactory = (deps, fs, path) => {
/**
 * Locking and durable-write protection for memory.md.
 *
 * Lock order is always memory.lock → evidence.lock. Callers that already hold
 * memory.lock must never re-acquire it; nested acquisition deadlocks. The
 * lock file is held with `wx` create; a stale lock is only reclaimed when the
 * recorded owner process is confirmed dead, never by age alone.
 */


const MEMORY_LOCK_FILE = 'memory.lock';
const EVIDENCE_LOCK_FILE = 'evidence.lock';

function memoryPaths(projectRoot, { baseDir } = {}) {
  const root = path.resolve(projectRoot || process.cwd());
  // 单槽选址（4.0.0）：调用方传入所选库目录时锁落在同一库；缺省即 .psm/。
  const base = baseDir ? path.resolve(baseDir) : path.join(root, '.psm');
  return {
    root,
    base,
    memory: path.join(base, 'memory.md'),
    ledger: path.join(base, 'evidence.jsonl'),
    lock: path.join(base, MEMORY_LOCK_FILE),
    evidenceLock: path.join(base, EVIDENCE_LOCK_FILE),
  };
}

function ownerAlive(lockFile) {
  try {
    const meta = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (typeof meta.pid === 'number' && meta.pid > 0) {
      try { process.kill(meta.pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
    }
  } catch { /* unreadable or racing removal: owner unknown */ }
  return null; // unknown owner → do not delete
}

function tryAcquire(lockFile) {
  try {
    const fd = fs.openSync(lockFile, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }));
    fs.closeSync(fd);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
}

function release(lockFile) {
  try { fs.unlinkSync(lockFile); } catch { /* already released */ }
}

function sleepSync(ms) {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, Math.max(1, ms));
}

/**
 * Synchronous acquisition for CLI use. Waits up to timeoutMs. A lock whose
 * recorded owner is confirmed dead is reclaimed; any other case times out.
 */
function acquireLockSync(lockFile, { timeoutMs = 15000 } = {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const started = Date.now();
  while (!tryAcquire(lockFile)) {
    if (Date.now() - started >= timeoutMs) throw Error(`${path.basename(lockFile)} 锁超时，拒绝写入`);
    if (ownerAlive(lockFile) === false) { try { fs.unlinkSync(lockFile); } catch { /* raced */ } continue; }
    sleepSync(50);
  }
  return { release: () => release(lockFile) };
}

/**
 * Non-blocking acquisition for HTTP use. Returns null when busy so the server
 * can answer 503 immediately instead of stalling the event loop.
 */
function tryAcquireLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  if (!tryAcquire(lockFile)) return null;
  return { release: () => release(lockFile) };
}

/**
 * Acquire memory.lock then evidence.lock (the only legal order). Returns null
 * when either is busy; any lock already taken is released before returning.
 */
function tryAcquireStoreLocks(projectRoot, { baseDir } = {}) {
  const { lock, evidenceLock } = memoryPaths(projectRoot, { baseDir });
  const memory = tryAcquireLock(lock);
  if (!memory) return null;
  const evidence = tryAcquireLock(evidenceLock);
  if (!evidence) { memory.release(); return null; }
  return { release: () => { evidence.release(); memory.release(); } };
}

/** Blocking variant of tryAcquireStoreLocks for CLI paths. */
function acquireStoreLocksSync(projectRoot, options = {}) {
  const { lock, evidenceLock } = memoryPaths(projectRoot, options);
  const memory = acquireLockSync(lock, options);
  try {
    const evidence = acquireLockSync(evidenceLock, options);
    return { release: () => { evidence.release(); memory.release(); } };
  } catch (error) { memory.release(); throw error; }
}

function acquireMemoryLockSync(projectRoot, options = {}) {
  const { lock } = memoryPaths(projectRoot, options);
  return acquireLockSync(lock, options);
}

function tryAcquireMemoryLock(projectRoot, options = {}) {
  const { lock } = memoryPaths(projectRoot, options);
  return tryAcquireLock(lock);
}

/**
 * Atomic same-directory replacement: write a temp file, fsync, rename.
 * The temp file is cleaned up on failure so a crash never leaves a torn file.
 */
function atomicReplace(targetFile, bytes) {
  const temp = `${targetFile}.psm-${process.pid}-${Date.now()}.tmp`;
  try {
    const fd = fs.openSync(temp, 'w');
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(temp, targetFile);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* temp may not exist */ }
    throw error;
  }
}

  return { MEMORY_LOCK_FILE, EVIDENCE_LOCK_FILE, memoryPaths, acquireLockSync, tryAcquireLock, tryAcquireStoreLocks, acquireStoreLocksSync, acquireMemoryLockSync, tryAcquireMemoryLock, atomicReplace };
};

const ledgerFactory = (deps, crypto, fs, path) => {
/**
 * Append-only, body-free evidence ledger for psm.
 *
 * The ledger deliberately lives outside memory.md.  memory.md remains the
 * human-curated source of record text while this file is the durable source
 * for score projections and provenance.
 */



const LEDGER_VERSION = 1;
const LEDGER_FILE = 'evidence.jsonl';
const LOCK_FILE = 'evidence.lock';

const EVENT_KINDS = new Set([
  'human_positive',
  'human_negative',
  'applied_success',
  'applied_failure',
  'still_valid',
  'review_candidate',
  'legacy_positive',
  'legacy_negative',
  'projection_reset',
  'projection_repair',
  'merge_lineage',
]);
const EVENT_SOURCES = new Set(['manual', 'automatic', 'migration', 'system']);
const SCORE_KINDS = new Set(['human_positive', 'human_negative', 'applied_success', 'applied_failure', 'still_valid', 'legacy_positive', 'legacy_negative']);
const POSITIVE_KINDS = new Set(['human_positive', 'applied_success', 'still_valid', 'legacy_positive']);
const NEGATIVE_KINDS = new Set(['human_negative', 'applied_failure', 'legacy_negative']);
const EVENT_KEYS = new Set([
  'schema_version', 'event_id', 'record_id', 'record_version', 'task_id', 'kind',
  'observed_at', 'source', 'quantity', 'projection',
  'lineage',
]);
const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const RECORD_ID_RE = /^(?:\d{4}|[1-9]\d{4,})$/;
const VERSION_RE = /^[a-f0-9]{64}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function ledgerPaths(projectRoot, { baseDir } = {}) {
  const root = path.resolve(projectRoot || process.cwd());
  // 统一选址（spec §2.1 / 工单 14）：调用方传入选定库目录时账本与账本锁落在
  // 同一库；缺省维持旧目录形态，独立调用方行为不变。
  const base = baseDir ? path.resolve(baseDir) : path.join(root, '.psm');
  return { root, base, ledger: path.join(base, LEDGER_FILE), lock: path.join(base, LOCK_FILE) };
}

function recordVersion(record) {
  if (!record || typeof record !== 'object') throw new TypeError('record 必须是对象');
  const semantic = {
    id: String(record.id || ''),
    type: String(record.type || ''),
    status: String(record.status || ''),
    group: record.group ?? null,
    content: String(record.content || '').replace(/\r\n/g, '\n').trim(),
  };
  return crypto.createHash('sha256').update(JSON.stringify(semantic), 'utf8').digest('hex');
}

function issue(message, line = undefined, kind = 'ledger') {
  return { kind, message, ...(line === undefined ? {} : { line }), impact: 'fatal' };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalEvent(event) {
  return JSON.stringify(event);
}

/** 比对用规范化：observed_at 由宿主生成时省略即补默认，不得把重试变成假冲突（见 appendEvent）。 */
function comparableEvent(event) {
  const { observed_at, ...rest } = event;
  return rest;
}

function validateProjection(value) {
  if (!isPlainObject(value)) throw Error('projection 必须是对象');
  const keys = Object.keys(value);
  if (keys.some((key) => key !== 'positive' && key !== 'negative')) throw Error('projection 只允许 positive/negative');
  for (const key of ['positive', 'negative']) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) throw Error(`projection.${key} 必须是非负安全整数`);
  }
}

function validateLineage(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw Error('lineage 必须是 1..100 项数组');
  for (const item of value) {
    if (!isPlainObject(item) || Object.keys(item).some((key) => key !== 'record_id' && key !== 'record_version')) {
      throw Error('lineage 项字段非法');
    }
    if (!RECORD_ID_RE.test(String(item.record_id || '')) || !VERSION_RE.test(String(item.record_version || ''))) {
      throw Error('lineage 项必须包含合法 record_id/record_version');
    }
  }
}

function validateEvent(event, line = undefined) {
  if (!isPlainObject(event)) throw Error('事件必须是 JSON 对象');
  for (const key of Object.keys(event)) if (!EVENT_KEYS.has(key)) throw Error(`事件含未知字段: ${key}`);
  if (event.schema_version !== LEDGER_VERSION) throw Error(`不支持 evidence schema 版本: ${event.schema_version}`);
  for (const key of ['event_id', 'record_id', 'record_version', 'task_id', 'kind', 'observed_at', 'source']) {
    if (typeof event[key] !== 'string' || !event[key]) throw Error(`事件缺少合法 ${key}`);
  }
  if (!EVENT_ID_RE.test(event.event_id) || !EVENT_ID_RE.test(event.task_id)) throw Error('event_id/task_id 含非法字符');
  if (!RECORD_ID_RE.test(event.record_id)) throw Error(`非法 record_id: ${event.record_id}`);
  if (!VERSION_RE.test(event.record_version)) throw Error('record_version 必须是 sha256 摘要');
  if (!EVENT_KINDS.has(event.kind)) throw Error(`未知 evidence kind: ${event.kind}`);
  if (!TIME_RE.test(event.observed_at) || Number.isNaN(Date.parse(event.observed_at))) throw Error('observed_at 必须是 UTC 秒级时间');
  if (!EVENT_SOURCES.has(event.source)) throw Error(`未知 evidence source: ${event.source}`);
  if (event.quantity !== undefined && (!Number.isSafeInteger(event.quantity) || event.quantity < 1 || event.quantity > 1000000)) throw Error('quantity 必须是 1..1000000 的整数');
  if (event.projection !== undefined) validateProjection(event.projection);
  if (event.lineage !== undefined) validateLineage(event.lineage);
  if (event.kind === 'projection_repair' && event.projection === undefined) throw Error('projection_repair 必须包含 projection');
  if (event.kind === 'projection_reset' && event.projection !== undefined) throw Error('projection_reset 不得包含 projection');
  return event;
}

function parseLedger(text) {
  if (typeof text !== 'string') throw new TypeError('ledger 文本必须是字符串');
  if (!text) return { events: [], byId: new Map(), errors: [] };
  if (!text.endsWith('\n')) throw Error('evidence ledger 末行不完整，拒绝加载');
  const events = [];
  const byId = new Map();
  const errors = [];
  const lines = text.split('\n').slice(0, -1);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) {
      errors.push(issue('evidence ledger 含空白行', index + 1));
      continue;
    }
    let event;
    try {
      event = JSON.parse(line);
      validateEvent(event, index + 1);
    } catch (error) {
      errors.push(issue(error.message, index + 1));
      continue;
    }
    const existing = byId.get(event.event_id);
    if (existing && canonicalEvent(existing) !== canonicalEvent(event)) {
      errors.push(issue(`event_id 冲突: ${event.event_id}`, index + 1));
      continue;
    }
    if (!existing) {
      byId.set(event.event_id, event);
      events.push(event);
    }
  }
  if (errors.length) throw Error(errors.map((error) => `${error.message}${error.line ? ` (line ${error.line})` : ''}`).join('；'));
  return { events, byId, errors };
}

function readLedger(projectRoot, { required = true, baseDir } = {}) {
  const file = ledgerPaths(projectRoot, { baseDir }).ledger;
  if (!fs.existsSync(file)) {
    if (required) throw Error('缺少 evidence ledger；先运行 init 或 evidence migrate');
    return { events: [], byId: new Map(), errors: [], missing: true };
  }
  return { ...parseLedger(fs.readFileSync(file, 'utf8')), missing: false };
}

function initializeLedger(projectRoot, { baseDir } = {}) {
  const { base, ledger } = ledgerPaths(projectRoot, { baseDir });
  fs.mkdirSync(base, { recursive: true });
  if (!fs.existsSync(ledger)) fs.writeFileSync(ledger, '');
}

function sleep(ms) {
  const until = Date.now() + ms;
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, Math.max(1, ms));
  return until;
}

function withLock(projectRoot, action, { timeoutMs = 15000, baseDir } = {}) {
  const { base, lock } = ledgerPaths(projectRoot, { baseDir });
  fs.mkdirSync(base, { recursive: true });
  const started = Date.now();
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }));
      fs.closeSync(fd);
      acquired = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // 死锁回收：仅当锁内 pid 已死才删除；读不出 pid 或判活失败一律保留等待，
      // 不得仅凭锁文件年龄删除可能仍被活进程持有的锁（规格）。
      try {
        const pid = JSON.parse(fs.readFileSync(lock, 'utf8')).pid;
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); } catch (killError) {
            if (killError.code === 'ESRCH') fs.unlinkSync(lock); // 进程已死：回收
            // EPERM 或其他：视为存活，继续等待
          }
        }
      } catch { /* 锁刚好被释放或内容不可读：本轮不删，继续等待 */ }
      if (Date.now() - started >= timeoutMs) throw Error('evidence ledger 锁超时，拒绝写入');
      sleep(15);
    }
  }
  try { return action(); } finally { try { fs.unlinkSync(lock); } catch { /* lock already released */ } }
}

function defaultEventId(input) {
  return `manual-${crypto.randomUUID()}`;
}

function appendEvent(projectRoot, input, { baseDir } = {}) {
  return withLock(projectRoot, () => {
    const current = readLedger(projectRoot, { baseDir });
    const event = {
      schema_version: LEDGER_VERSION,
      event_id: input.event_id || defaultEventId(input),
      record_id: String(input.record_id || input.recordId || ''),
      record_version: String(input.record_version || input.recordVersion || ''),
      task_id: String(input.task_id || input.taskId || `manual-${process.pid}`),
      kind: String(input.kind || ''),
      observed_at: input.observed_at || input.observedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      source: String(input.source || 'manual'),
    };
    if (input.quantity !== undefined) event.quantity = input.quantity;
    if (input.projection !== undefined) event.projection = input.projection;
    if (input.lineage !== undefined) event.lineage = input.lineage;
    validateEvent(event);
    const existing = current.byId.get(event.event_id);
    if (existing) {
      // observed_at is generated by the host when omitted. It must not turn a
      // retried stable event into a false conflict across process restarts.
      const comparable = (item) => { const { observed_at, ...rest } = item; return rest; };
      if (canonicalEvent(comparable(existing)) !== canonicalEvent(comparable(event))) throw Error(`event_id 冲突: ${event.event_id}`);
      return { applied: false, duplicate: true, event: existing, projection: projectEvents(current.events, event.record_id, event.record_version) };
    }
    fs.appendFileSync(ledgerPaths(projectRoot, { baseDir }).ledger, `${canonicalEvent(event)}\n`, 'utf8');
    const events = [...current.events, event];
    return { applied: true, duplicate: false, event, projection: projectEvents(events, event.record_id, event.record_version) };
  }, { baseDir });
}

/**
 * 在「调用方已按 memory.lock→evidence.lock 持锁」的前提下落账（工单 08 复核
 * 门禁 08-2 的内部确认通道）。不做任何加锁；校验、幂等与追加语义与 appendEvent
 * 完全一致（event_id 幂等、observed_at 兼容比对、锁内重读）。公共路径必须继续
 * 用 appendEvent；只有已持双锁的通道才可调用本函数，否则失去并发保护。
 */
function appendEventLockedHeld(projectRoot, input, { baseDir } = {}) {
  const { ledger } = ledgerPaths(projectRoot, { baseDir });
  const current = readLedger(projectRoot, { baseDir });
  const event = {
    schema_version: LEDGER_VERSION,
    event_id: input.event_id || defaultEventId(input),
    record_id: String(input.record_id || input.recordId || ''),
    record_version: String(input.record_version || input.recordVersion || ''),
    task_id: String(input.task_id || input.taskId || `manual-${process.pid}`),
    kind: String(input.kind || ''),
    observed_at: input.observed_at || input.observedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    source: String(input.source || 'manual'),
  };
  if (input.quantity !== undefined) event.quantity = input.quantity;
  if (input.projection !== undefined) event.projection = input.projection;
  if (input.lineage !== undefined) event.lineage = input.lineage;
  validateEvent(event);
  const existing = current.byId.get(event.event_id);
  if (existing) {
    if (canonicalEvent(comparableEvent(existing)) !== canonicalEvent(comparableEvent(event))) throw Error(`event_id 冲突: ${event.event_id}`);
    return { applied: false, duplicate: true, event: existing, projection: projectEvents(current.events, event.record_id, event.record_version) };
  }
  fs.appendFileSync(ledger, `${canonicalEvent(event)}\n`, 'utf8');
  const events = [...current.events, event];
  return { applied: true, duplicate: false, event, projection: projectEvents(events, event.record_id, event.record_version) };
}

function projectEvents(events, recordId, recordVersion) {
  const relevant = events.filter((event) => event.record_id === String(recordId) && event.record_version === String(recordVersion));
  let positive = 0;
  let negative = 0;
  let lastScoredAt = '';
  const lineage = [];
  for (const event of relevant) {
    if (event.kind === 'projection_reset') { positive = 0; negative = 0; lastScoredAt = ''; }
    else if (event.kind === 'projection_repair') {
      positive = event.projection.positive;
      negative = event.projection.negative;
      lastScoredAt = event.observed_at;
    }
    else {
      const quantity = event.quantity || 1;
      if (POSITIVE_KINDS.has(event.kind)) positive += quantity;
      if (NEGATIVE_KINDS.has(event.kind)) negative += quantity;
      if (SCORE_KINDS.has(event.kind) && event.observed_at > lastScoredAt) lastScoredAt = event.observed_at;
    }
    if (Array.isArray(event.lineage)) for (const item of event.lineage) {
      if (!lineage.some((entry) => entry.record_id === item.record_id && entry.record_version === item.record_version)) lineage.push(item);
    }
  }
  return { positive, negative, last_scored_at: lastScoredAt, event_count: relevant.length, lineage };
}

function projectRecord(projectRoot, record, { baseDir } = {}) {
  const ledger = readLedger(projectRoot, { baseDir });
  return { ...record, ...projectEvents(ledger.events, record.id, recordVersion(record)), record_version: recordVersion(record) };
}

function inspectLedger(projectRoot, filters = {}, { baseDir } = {}) {
  const ledger = readLedger(projectRoot, { baseDir });
  const events = ledger.events.filter((event) => (!filters.event_id || event.event_id === filters.event_id)
    && (!filters.record_id || event.record_id === String(filters.record_id))
    && (!filters.record_version || event.record_version === filters.record_version));
  return { schema_version: LEDGER_VERSION, path: ledgerPaths(projectRoot, { baseDir }).ledger, count: events.length, events };
}

function validateLedger(projectRoot, { baseDir } = {}) {
  const ledger = readLedger(projectRoot, { baseDir });
  return { schema_version: LEDGER_VERSION, path: ledgerPaths(projectRoot, { baseDir }).ledger, count: ledger.events.length, valid: true };
}

function migrateLegacyScores(projectRoot, records, { baseDir } = {}) {
  initializeLedger(projectRoot, { baseDir });
  const ledger = readLedger(projectRoot, { required: false, baseDir });
  const migrated = [];
  for (const record of records) {
    const version = recordVersion(record);
    for (const [kind, count] of [['legacy_positive', record.positive], ['legacy_negative', record.negative]]) {
      if (!Number.isSafeInteger(count) || count < 0 || count > 1000000) throw Error(`记录 ${record.id} 的历史评分非法`);
      for (let index = 0; index < count; index += 1) {
        migrated.push(appendEvent(projectRoot, {
          event_id: `legacy-${record.id}-${version.slice(0, 16)}-${kind}-${index + 1}`,
          record_id: record.id,
          record_version: version,
          task_id: 'legacy-migration',
          kind,
          source: 'migration',
          observed_at: record.last_scored_at || record.created_at,
        }, { baseDir }));
      }
    }
  }
  return { migrated: migrated.filter((item) => item.applied).length, duplicates: migrated.filter((item) => item.duplicate).length };
}

  return { LEDGER_VERSION, LEDGER_FILE, LOCK_FILE, EVENT_KINDS, EVENT_SOURCES, ledgerPaths, recordVersion, parseLedger, readLedger, initializeLedger, appendEvent, appendEventLockedHeld, projectEvents, projectRecord, inspectLedger, validateLedger, migrateLegacyScores };
};

const tagsFactory = (deps, fs, path) => {
/** Optional, derived topic metadata. Never changes memory.md or evidence versions. */


const TAG_LIMIT = 8;
const TAG_PATTERN = /^[a-z0-9][a-z0-9_-]*(:[a-z0-9][a-z0-9_.-]*)?$/;
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function keys(value, allowed, label) {
  if (!plain(value) || Object.keys(value).some((key) => !allowed.includes(key))) throw Error(`${label} 含未知字段或不是对象`);
}
function tagList(value = []) {
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== 'string' || tag.length > 128 || !TAG_PATTERN.test(tag))) throw Error('标签必须是小写 name 或 key:value');
  return [...new Set(value)];
}
function literals(value = []) {
  if (!Array.isArray(value) || value.length > 64 || value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 128)) throw Error('关键词必须是非空字面量数组，每项最多 128 字符');
  return [...new Set(value.map((item) => item.trim()))];
}

function normaliseTaxonomy(value = { version: 1, tags: [], overrides: {} }) {
  keys(value, ['version', 'tags', 'overrides'], '分类标准');
  if (value.version !== 1 || !Array.isArray(value.tags) || value.tags.length > 256) throw Error('分类标准要求 version=1 和最多 256 项 tags');
  const seen = new Set();
  const tags = value.tags.map((rule) => {
    keys(rule, ['name', 'any', 'all'], '标签规则');
    const [name] = tagList([rule.name]);
    if (seen.has(name)) throw Error(`重复标签: ${name}`);
    seen.add(name);
    return { name, any: literals(rule.any), all: literals(rule.all) };
  });
  const overrides = {};
  keys(value.overrides ?? {}, Object.keys(value.overrides ?? {}), 'overrides');
  if (Object.keys(value.overrides ?? {}).length > 100000) throw Error('overrides 超过上限');
  for (const [id, override] of Object.entries(value.overrides ?? {})) {
    if (!/^(?:\d{4}|[1-9]\d{4,})$/.test(id)) throw Error(`非法记录 ID: ${id}`);
    keys(override, ['add', 'remove'], 'override');
    const add = tagList(override.add); const remove = tagList(override.remove);
    if (add.length > TAG_LIMIT || remove.length > 256) throw Error('override 标签数量超过上限');
    overrides[id] = { add, remove };
  }
  return { version: 1, tags, overrides };
}

function deriveTags(record, taxonomy = normaliseTaxonomy()) {
  const content = String(record.content || '');
  const candidates = new Set();
  for (const match of content.matchAll(/^\s*\[([a-z0-9][a-z0-9_-]*)=([a-z0-9][a-z0-9_.,-]*)\]/gm)) {
    for (const value of match[2].split(',')) {
      const tag = `${match[1]}:${value}`;
      if (tag.length <= 128 && TAG_PATTERN.test(tag)) candidates.add(tag);
    }
  }
  const lower = content.toLowerCase();
  for (const rule of taxonomy.tags) {
    if ((rule.any.length || rule.all.length)
      && (!rule.any.length || rule.any.some((word) => lower.includes(word.toLowerCase())))
      && rule.all.every((word) => lower.includes(word.toLowerCase()))) candidates.add(rule.name);
  }
  const override = Object.hasOwn(taxonomy.overrides, record.id) ? taxonomy.overrides[record.id] : { add: [], remove: [] };
  for (const tag of override.add) candidates.add(tag);
  for (const tag of override.remove) candidates.delete(tag);
  // Explicit additions take precedence over the eight-tag cap; display order
  // remains taxonomy declaration order, then lexical for unregistered tags.
  const priority = [...override.add, ...candidates].filter((tag) => candidates.has(tag));
  const selected = new Set([...new Set(priority)].slice(0, TAG_LIMIT));
  const order = new Map(taxonomy.tags.map((rule, index) => [rule.name, index]));
  return [...selected].sort((a, b) => (order.get(a) ?? 1000000) - (order.get(b) ?? 1000000) || a.localeCompare(b, 'en'));
}

function loadTagTaxonomy(projectRoot, { baseDir } = {}) {
  // 统一选址（spec §2.1 / 工单 14）：标签文件跟随选定库目录；缺省维持旧目录。
  const base = baseDir ? baseDir : path.join(projectRoot, '.psm');
  const file = path.join(base, 'tags.json');
  try {
    const stat = fs.statSync(file);
    if (stat.size > 1024 * 1024) throw Error('tags.json 超过 1 MiB');
    const text = fs.readFileSync(file, 'utf8');
    return { taxonomy: text.trim() ? normaliseTaxonomy(JSON.parse(text)) : normaliseTaxonomy(), diagnostics: [], enabled: true };
  } catch (error) {
    if (error.code === 'ENOENT') return { taxonomy: normaliseTaxonomy(), diagnostics: [], enabled: true };
    return { taxonomy: normaliseTaxonomy(), enabled: false, diagnostics: [{ kind: 'tags', message: `标签降级: ${error.message}`, impact: 'warning' }] };
  }
}

function tagRecords(records, loaded) {
  return records.map((record) => ({ ...record, tags: loaded.enabled ? deriveTags(record, loaded.taxonomy) : [] }));
}

/** Conservative suggestions: existing prefixes and recurring identifier tokens. */
function suggestTaxonomy(records, loaded = { taxonomy: normaliseTaxonomy(), enabled: true }) {
  const counts = new Map();
  const existing = loaded.enabled ? loaded.taxonomy : normaliseTaxonomy();
  const prefixRules = new Map(existing.tags.map((rule) => [rule.name, rule]));
  for (const record of records) {
    for (const tag of deriveTags(record)) if (!prefixRules.has(tag)) prefixRules.set(tag, { name: tag, any: [], all: [] });
    const terms = new Set(String(record.content || '').toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) || []);
    for (const term of terms) counts.set(term, (counts.get(term) || 0) + 1);
  }
  const stop = new Set(['the', 'and', 'true', 'false', 'null', 'node', 'root', 'http', 'https', 'host_scope']);
  const candidates = [...counts].filter(([word, count]) => count >= 2 && !stop.has(word) && TAG_PATTERN.test(word))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'en')).slice(0, 32)
    .map(([word, count]) => ({ term: word, record_count: count }));
  const proposed = [...prefixRules.values()];
  const taxonomy = normaliseTaxonomy({ version: 1, tags: proposed.slice(0, 256), overrides: existing.overrides });
  const projected = tagRecords(records, { taxonomy, enabled: true });
  return { taxonomy, candidates, truncated_tags: Math.max(0, proposed.length - 256), total_records: records.length, covered_records: projected.filter((record) => record.tags.length).length,
    uncovered_ids: projected.filter((record) => !record.tags.length).map((record) => record.id) };
}

  return { TAG_LIMIT, TAG_PATTERN, normaliseTaxonomy, deriveTags, loadTagTaxonomy, tagRecords, suggestTaxonomy };
};

const cacheFactory = (deps, crypto, fs, path) => {
  const { TYPES } = deps;
/**
 * Cache core for psm.
 *
 * The cache is a cross-session staging area for candidate writes produced by
 * the automatic flows. It holds raw candidates only: entries are appended and
 * never merged, so one record may accumulate contradictory entries (+1 and
 * -1, several updates) that the `-c` flow resolves with the user.
 *
 * Only the CLI reads or writes this file. The agent layer asks the CLI for
 * groups and applies one entry at a time.
 *
 * Storage is JSON Lines (one entry per line) so a reader never observes a
 * torn record: every mutation rewrites the file atomically under cache.lock.
 */




const CACHE_FILE = 'cache.jsonl';
const CACHE_LOCK_FILE = 'cache.lock';
const CACHE_VERSION = 1;

/** The five candidate operations a cache entry may describe. */
const CACHE_OPS = new Set(['add', 'update', 'delete', '+1', '-1']);
/** Persistent entry states. `stale` is derived at read time, never stored. */
const CACHE_STATUSES = new Set(['pending', 'applied', 'discarded']);
const ENTRY_KEYS = new Set([
  'event_id', 'type', 'target_refid', 'target_record_version', 'base_content',
  'payload', 'evidence', 'source', 'created_at', 'processed_at', 'status',
]);
const EVIDENCE_KEYS = new Set(['reason', 'observation', 'event_id', 'kind', 'observed_at']);
/** Pending backlog above this count produces a non-blocking warning. */
const PENDING_WARNING_THRESHOLD = 20;
/** Ledger kinds an automatic flow can originate; they keep source=automatic. */
const AUTOMATIC_EVIDENCE_KINDS = new Set(['applied_success', 'applied_failure', 'still_valid']);

function cachePaths(projectRoot, { baseDir } = {}) {
  const root = path.resolve(projectRoot || process.cwd());
  // 统一选址（spec §2.1 / 工单 14）：调用方传入选定库目录时 cache 与其锁落在
  // 同一库；缺省维持旧目录形态，独立调用方行为不变。
  const base = baseDir ? path.resolve(baseDir) : path.join(root, '.psm');
  return { root, base, file: path.join(base, CACHE_FILE), lock: path.join(base, CACHE_LOCK_FILE) };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Stable idempotency key: hash(operation + target + payload fingerprint +
 * session source).
 *
 * The session dimension is what makes 「同一操作在同一会话内重复触发不重复堆条目」
 * and 「每条每会话一次投票」两件事同时成立：同一会话内的同一操作得同一个 id
 * 并被去重；换一个会话再提一次则是新候选，按卡 01「重复新增原样留存」留在
 * cache 里交给 `-c` 取舍，而不是被静默合并。
 */
function cacheEventId({ type, target_refid = '', fingerprint = '', source = '' }) {
  const canonical = JSON.stringify([String(type), String(target_refid), String(fingerprint), String(source)]);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32);
}

/** Payload fingerprint: exactly what the entry would write, nothing else. */
function payloadFingerprint({ content = null, record_type = null, group = null } = {}) {
  if (content === null || content === undefined) return '';
  return crypto.createHash('sha256')
    .update(JSON.stringify([String(content), record_type ?? null, group ?? null]), 'utf8')
    .digest('hex');
}

function normaliseEvidence(evidence) {
  if (evidence === undefined || evidence === null) {
    return { reason: '', observation: '', event_id: null, kind: null, observed_at: null };
  }
  if (!isPlainObject(evidence)) throw Error('evidence 必须是对象');
  for (const key of Object.keys(evidence)) if (!EVIDENCE_KEYS.has(key)) throw Error(`evidence 含未知字段: ${key}`);
  const text = (value) => (value === undefined || value === null ? '' : String(value));
  const nullable = (value) => (value === undefined || value === null ? null : String(value));
  const observedAt = nullable(evidence.observed_at);
  // 观察时间只在账本可接受的 UTC 秒级格式下保留；其余丢弃，由落库时补当前时间。
  if (observedAt !== null && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(observedAt)) {
    throw Error('evidence.observed_at 必须是 UTC 秒级时间（如 2026-10-24T00:00:00Z）');
  }
  return {
    reason: text(evidence.reason),
    observation: text(evidence.observation),
    event_id: nullable(evidence.event_id),
    kind: nullable(evidence.kind),
    observed_at: observedAt,
  };
}

/** 载荷：新增或修改的正文、记录类型与分组；无正文的操作为 null。 */
function normalisePayload(payload) {
  if (payload === undefined || payload === null) return null;
  if (!isPlainObject(payload)) throw Error('payload 必须是对象');
  for (const key of Object.keys(payload)) {
    if (!['content', 'record_type', 'group'].includes(key)) throw Error(`payload 含未知字段: ${key}`);
  }
  const content = payload.content === undefined || payload.content === null ? null : String(payload.content);
  const recordType = payload.record_type === undefined || payload.record_type === null ? null : String(payload.record_type);
  const group = payload.group === undefined || payload.group === null ? null : String(payload.group);
  return { content, record_type: recordType, group };
}

function normaliseEntry(entry) {
  if (!isPlainObject(entry)) throw Error('cache 条目必须是 JSON 对象');
  for (const key of Object.keys(entry)) if (!ENTRY_KEYS.has(key)) throw Error(`cache 条目含未知字段: ${key}`);
  const type = String(entry.type || '');
  if (!CACHE_OPS.has(type)) throw Error(`cache 条目 type 非法: ${type}`);
  const status = String(entry.status || '');
  if (!CACHE_STATUSES.has(status)) throw Error(`cache 条目 status 非法: ${status}`);
  const eventId = String(entry.event_id || '');
  if (!/^[a-f0-9]{32}$/.test(eventId)) throw Error(`cache 条目 event_id 非法: ${eventId}`);
  const target = entry.target_refid === undefined || entry.target_refid === null ? null : String(entry.target_refid);
  const targetVersion = entry.target_record_version === undefined || entry.target_record_version === null
    ? null : String(entry.target_record_version);
  if ((type === 'add') !== (target === null)) throw Error('cache 条目 target_refid 与 type 不匹配');
  if (target !== null && !/^(?:\d{4}|[1-9]\d{4,})$/.test(target)) throw Error(`cache 条目 target_refid 非法: ${target}`);
  if (targetVersion !== null && !/^[a-f0-9]{64}$/.test(targetVersion)) throw Error('cache 条目 target_record_version 非法');
  const payload = normalisePayload(entry.payload);
  if ((type === 'add' || type === 'update') !== (payload !== null)) throw Error('cache 条目 payload 与 type 不匹配');
  if (payload && payload.record_type !== null && !TYPES.has(payload.record_type)) {
    throw Error(`cache 条目 payload.record_type 非法: ${payload.record_type}`);
  }
  const baseContent = entry.base_content === undefined || entry.base_content === null ? null : String(entry.base_content);
  if (baseContent !== null && target === null) throw Error('cache 条目 base_content 只适用于有目标记录的条目');
  const processedAt = entry.processed_at === undefined || entry.processed_at === null ? null : String(entry.processed_at);
  if (processedAt !== null && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(processedAt)) {
    throw Error(`cache 条目 processed_at 非法: ${processedAt}`);
  }
  if (processedAt !== null && status === 'pending') throw Error('cache 条目 processed_at 只适用于已处理条目');
  return {
    event_id: eventId,
    type,
    target_refid: target,
    target_record_version: targetVersion,
    base_content: baseContent,
    payload,
    evidence: normaliseEvidence(entry.evidence),
    source: String(entry.source || ''),
    created_at: String(entry.created_at || ''),
    processed_at: processedAt,
    status,
  };
}

/** Parse the whole cache. A malformed entry is fatal: never drop evidence. */
function parseCache(text) {
  if (typeof text !== 'string') throw new TypeError('cache 文本必须是字符串');
  if (!text.trim()) return [];
  if (!text.endsWith('\n')) throw Error('cache 文件末行不完整，拒绝加载');
  const entries = [];
  const seen = new Set();
  const lines = text.split('\n').slice(0, -1);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) throw Error(`cache 文件含空白行 (line ${index + 1})`);
    let entry;
    try {
      entry = normaliseEntry(JSON.parse(line));
    } catch (error) {
      throw Error(`cache 条目非法 (line ${index + 1}): ${error.message}`);
    }
    if (seen.has(entry.event_id)) throw Error(`cache 条目 event_id 重复: ${entry.event_id}`);
    seen.add(entry.event_id);
    entries.push(entry);
  }
  return entries;
}

function readCache(projectRoot, { baseDir } = {}) {
  const { file } = cachePaths(projectRoot, { baseDir });
  if (!fs.existsSync(file)) return [];
  return parseCache(fs.readFileSync(file, 'utf8'));
}

function serialiseCache(entries) {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');
}

/** Rewrite the cache file atomically. The caller holds cache.lock. */
function writeCache(projectRoot, entries, { baseDir } = {}) {
  const { file, base } = cachePaths(projectRoot, { baseDir });
  fs.mkdirSync(base, { recursive: true });
  const bytes = Buffer.from(serialiseCache(entries), 'utf8');
  const temp = `${file}.psm-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(temp, bytes);
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* temp may not exist */ }
    throw error;
  }
}

/**
 * Derive the stale marker for every pending entry.
 *
 * `versions` maps record id to the current record version; `null` means the
 * version could not be determined (store unavailable), in which case staleness
 * stays unknown rather than being guessed.
 */
function deriveStale(entries, versions) {
  return entries.map((entry) => {
    if (entry.status !== 'pending' || entry.target_refid === null) return { ...entry, stale: false };
    if (!versions) return { ...entry, stale: null };
    const current = versions.get(entry.target_refid);
    if (current === undefined) return { ...entry, stale: true };
    return { ...entry, stale: current !== entry.target_record_version };
  });
}

/**
 * Group pending entries for the `-c` flow.
 *
 * - stale entries form their own group per target record;
 * - entries that target an existing record group by target refid;
 * - `add` entries stand alone, one candidate per group.
 */
function groupEntries(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const stale = entry.stale === true;
    const key = entry.target_refid === null
      ? `new:${entry.event_id}`
      : (stale ? `stale:${entry.target_refid}` : `target:${entry.target_refid}`);
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        kind: entry.target_refid === null ? 'new' : (stale ? 'stale' : 'target'),
        refid: entry.target_refid,
        stale,
        entries: [],
      });
    }
    groups.get(key).entries.push(entry);
  }
  const result = [...groups.values()];
  for (const group of result) {
    const votes = new Set(group.entries.filter((entry) => entry.type === '+1' || entry.type === '-1').map((entry) => entry.type));
    const updates = group.entries.filter((entry) => entry.type === 'update').length;
    group.conflict = votes.size > 1 || updates > 1 || (votes.size === 1 && group.entries.length > 1);
    group.count = group.entries.length;
  }
  return result;
}

  return { CACHE_FILE, CACHE_LOCK_FILE, CACHE_VERSION, CACHE_OPS, PENDING_WARNING_THRESHOLD, AUTOMATIC_EVIDENCE_KINDS, cachePaths, cacheEventId, payloadFingerprint, normaliseEvidence, normalisePayload, normaliseEntry, parseCache, readCache, writeCache, deriveStale, groupEntries };
};

const datarootFactory = (deps, fs, path) => {
// data-root.mjs — PSM 项目数据目录选址（4.0.0 单槽）。
//
// 数据目录唯一为 `.psm/`。旧目录名 `.project-self-memory/` 已彻底废弃：不再被
// 识别为活动库、不再参与优先级仲裁、不再被读取或写入。
//
// 旧目录只在「`.psm/` 不存在」时才被探测一次，且仅用于给出迁移提示——正常有库
// 的项目不付出任何兼容开销。探测到旧目录时返回 `slot: 'unmigrated'`，由调用层
// 停用全部读、写与召回，并指引用户运行一次性迁移命令 `migrate-slot`。
//
// 本模块只做选址与只读诊断，不做任何写入。调用层负责把「选址/诊断」与「实际
// 写入、审批绑定、锁」区分开：写入前须复核所选目录及文件状态，预览后选址变化
// 则拒绝受影响写入并重新预览。



/** 活动库目录名（4.0.0 起唯一）。 */
const SLOT = '.psm';
/** 已废弃的旧库目录名：仅用于迁移提示，永不作为活动库。 */
const UNMIGRATED_SLOT = '.project-self-memory';

/**
 * 判断目录形态（不跟随符号链接，拒绝把链接、非常规目录当成库目录）。
 * 返回 'dir' | 'symlink' | 'missing' | 'unusable'。
 */
function classifySlot(dir) {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) return 'symlink';
    if (st.isDirectory()) return 'dir';
    return 'unusable';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    return 'unusable'; // 权限等探测异常按不可用处理
  }
}

/**
 * 单槽选址。
 *
 * @param {string} projectRoot 项目根（调用方给定的项目目录）
 * @returns 选址结果对象：
 *   - slot: 'new' | 'unmigrated'   实际选中的槽位
 *   - dir:  绝对路径               所选数据目录（可能尚不存在，创建由调用层把关）
 *   - legacyDir: 旧目录绝对路径     仅 slot === 'unmigrated' 时非 null
 *   - diagnostics: 槽位诊断数组     目录异常或待迁移时非空，说明原因与处理范围
 *
 * 本函数零写入：只读探测，从不创建、修改或删除任何路径。
 */
function selectDataRoot(projectRoot) {
  const root = path.resolve(projectRoot || process.cwd());
  const dir = path.join(root, SLOT);
  const diagnostics = [];

  const kind = classifySlot(dir);

  // 1) 活动库是普通目录 → 直接使用。零额外探测。
  if (kind === 'dir') return { slot: 'new', dir, legacyDir: null, diagnostics };

  // 2) 活动库路径是符号链接或非常规文件 → 不可安全使用，只诊断不写入。
  if (kind === 'symlink' || kind === 'unusable') {
    diagnostics.push({
      slot: 'new', dir, severity: 'unusable',
      issue: kind === 'symlink'
        ? '库路径是符号链接，不是普通目录，不能安全当库目录使用'
        : '库路径存在但不是普通目录',
      handling: '停用记忆、只读诊断；不补缺、不重置。',
    });
    return { slot: 'new', dir, legacyDir: null, diagnostics };
  }

  // 3) 活动库缺失 → 此时才探测已废弃的旧目录，用于区分「真缺库」与「待迁移」。
  //    有库的项目永远走不到这里，因此不付出兼容开销。
  const legacyDir = path.join(root, UNMIGRATED_SLOT);
  if (classifySlot(legacyDir) !== 'missing') {
    diagnostics.push({
      slot: 'unmigrated', dir: legacyDir, severity: 'unmigrated',
      issue: `检测到已废弃的旧库目录 ${UNMIGRATED_SLOT}/；4.0.0 起不再识别该目录名`,
      handling: '读、写与召回全部停用；运行 `migrate-slot --preview` 查看迁移计划，确认后 `--apply` 搬迁到 .psm/。',
    });
    return { slot: 'unmigrated', dir, legacyDir, diagnostics };
  }

  // 4) 两者都不存在：按缺库处理，由调用层的 libraryState 判定并提示接入。
  return { slot: 'new', dir, legacyDir: null, diagnostics };
}

/** 确认绑定：同名目录被换掉不能复用旧授权；缺库绑定实际父目录。 */
function dataRootIdentity(projectRoot) {
  const { dir } = selectDataRoot(projectRoot);
  try {
    const stat = fs.lstatSync(dir, { bigint: true });
    if (!stat.isDirectory()) return null;
    return JSON.stringify([dir, fs.realpathSync(dir), String(stat.dev), String(stat.ino)]);
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
    try {
      const parent = path.dirname(dir);
      const stat = fs.statSync(parent, { bigint: true });
      return JSON.stringify([dir, path.join(fs.realpathSync(parent), path.basename(dir)), String(stat.dev), String(stat.ino), 'missing']);
    } catch { return null; }
  }
}

  return { SLOT, UNMIGRATED_SLOT, selectDataRoot, dataRootIdentity };
};

const tokenizerFactory = (deps) => {
/** 检索只对查询做中文分词。正文保留连续汉字供词面匹配，避免 ICU 在不同上下文切出不同边界。 */
const HAN = /\p{Script=Han}+/gu;
const IDENTIFIER = /[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu;
const QUESTION = /是什么|什么是|为什么|怎么办|怎么|如何|是否|需要|什么|的/gu;
const MAX_PAIRS = 32;
let segmenter;

function identifiers(text) {
  // 先隔离汉字，避免 ICU 拆散 Node.js、user_id、proxy-hy 等标识符。
  return new Set(text.replace(HAN, ' ').match(IDENTIFIER) || []);
}

function chineseSegmenter() {
  if (segmenter === undefined) {
    const Segmenter = globalThis.Intl?.Segmenter;
    segmenter = Segmenter?.supportedLocalesOf('zh').length
      ? new Segmenter('zh', { granularity: 'word' }) : null;
  }
  return segmenter;
}

function addPairs(text, pairs) {
  let previous = '';
  for (const char of text) {
    if (pairs.size >= MAX_PAIRS) break;
    if (previous) pairs.add(previous + char);
    previous = char;
  }
}

function compileQuery(text, icu) {
  text = text.toLowerCase();
  const ids = identifiers(text);
  const runs = text.match(HAN) || [];
  const words = new Set();
  const pairs = new Set();
  if (runs.length && icu === undefined) icu = chineseSegmenter();
  for (const run of runs) {
    for (const part of run.split(QUESTION)) {
      if (!part) continue;
      if (!icu) {
        addPairs(part, pairs);
        continue;
      }
      // 仅给连续碎字补词，不跨问词、标点或完整词拼接。
      let fragments = '';
      for (const { segment } of icu.segment(part)) {
        if ([...segment].length === 1) {
          fragments += segment;
        } else {
          addPairs(fragments, pairs);
          fragments = '';
          words.add(segment);
        }
      }
      addPairs(fragments, pairs);
    }
  }
  for (const word of words) pairs.delete(word);
  if (!ids.size && !words.size && !pairs.size) {
    // 单字或纯问词仍按原文查询，不能被误判为空任务而加载整个库。
    for (const run of runs) words.add(run);
  }
  const singleId = ids.size === 1 && runs.length > 0;
  // 只在纯定义问题中为“标识符 + 定义句”增加一个匹配信号，不按记录类型或项目特例排序。
  const [id] = ids;
  const definition = singleId && /是什么|什么是/u.test(text) && !words.size && !pairs.size
    ? new RegExp(`(?:^|[^\\p{L}\\p{N}_.-]|\\p{Script=Han})${id.replaceAll('.', '\\.')}\\s*(?:是|指的是|代表|用于)`, 'u')
    : null;
  const total = ids.size + words.size + pairs.size * 0.5 + Number(Boolean(definition));

  return (record) => {
    if (!total) return { score: 0.5, hasTask: false };
    const body = record.content.toLowerCase();
    const candidate = [record.type, record.group, body].filter(Boolean).join(' ').toLowerCase();
    let score = 0;
    if (ids.size) {
      const tokens = identifiers(candidate);
      for (const id of ids) if (tokens.has(id)) score++;
      // 单实体中文问题不能仅凭同主题命中别的实体。多关键词任务仍可部分匹配。
      if (singleId && !score) return { score: 0, hasTask: true };
    }
    for (const word of words) if (candidate.includes(word)) score++;
    for (const pair of pairs) if (candidate.includes(pair)) score += 0.5;
    if (definition?.test(body.replace(/[`*]/g, ''))) score++;
    return { score: score / total, hasTask: true };
  };
}

  return { compileQuery };
};

const retrievalFactory = (deps) => {
  const { compileQuery } = deps;
/**
 * Deterministic, body-safe context retrieval for MemorySession.
 *
 * This module intentionally contains no filesystem or shell access. The host
 * supplies structured records obtained through the memory CLI and receives a
 * bounded selection plus a body-free audit.
 */


const RETRIEVAL_VERSION = 'retrieval-v1';

// These are explicit compatibility defaults for older config.yaml files. They
// are deliberately bounded and use relevant mode; they never mean implicit
// "all" loading when a task supplies searchable context.
const DEFAULT_RETRIEVAL = Object.freeze({
  load_mode: 'relevant',
  max_context_tokens: 4096,
  max_records: 24,
  min_confidence: 0,
  min_utility: 0,
  min_freshness: 0,
});

const LOAD_MODES = new Set(['off', 'relevant', 'all']);
const TYPE_LABEL = Object.freeze({
  experience: '经验', pitfall: '避坑', decision: '决策', constraint: '约束', fact: '事实',
});
const TASK_TEXT_FIELDS = ['query', 'goal', 'objective', 'description', 'title', 'task'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const integer = (value) => Number.isSafeInteger(value);

function invalid(name, message) {
  throw new TypeError(`${name} ${message}`);
}

function normaliseRetrievalOptions(value, name = 'retrieval') {
  if (value === undefined || value === null) return { ...DEFAULT_RETRIEVAL };
  if (!isObject(value)) invalid(name, '必须是对象');
  const result = { ...DEFAULT_RETRIEVAL };
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(DEFAULT_RETRIEVAL, key)) invalid(name, `含未知键: ${key}`);
    result[key] = value[key];
  }
  if (!LOAD_MODES.has(result.load_mode)) invalid(`${name}.load_mode`, '必须为 off、relevant 或 all');
  for (const key of ['max_context_tokens', 'max_records']) {
    if (!integer(result[key]) || result[key] < 1 || result[key] > 10000000) invalid(`${name}.${key}`, '必须是 1..10000000 的安全整数');
  }
  for (const key of ['min_confidence', 'min_utility', 'min_freshness']) {
    if (!finite(result[key]) || result[key] < 0 || result[key] > 1) invalid(`${name}.${key}`, '必须是 0..1 的数字');
  }
  return result;
}

/** Parse the JSON returned by `memory.mjs inspect` without accepting bodies from logs. */
function parseStructuredStore(output) {
  let value;
  try { value = JSON.parse(String(output || '').trim()); } catch (error) {
    throw new Error(`结构化 memory inspect 输出非法: ${error.message}`);
  }
  const model = isObject(value?.model) ? value.model : value;
  if (!isObject(model) || !Array.isArray(model.records)) throw new Error('结构化 memory inspect 缺少 records');
  return model;
}

function taskText(task) {
  if (typeof task === 'string') return task;
  if (!isObject(task)) return '';
  const values = [];
  for (const key of TASK_TEXT_FIELDS) if (typeof task[key] === 'string') values.push(task[key]);
  for (const key of ['keywords', 'tags']) {
    if (Array.isArray(task[key])) values.push(task[key].join(' '));
    else if (typeof task[key] === 'string') values.push(task[key]);
  }
  return values.join(' ');
}

function projectedRatio(positive, negative) {
  const p = integer(positive) && positive >= 0 ? positive : 0;
  const n = integer(negative) && negative >= 0 ? negative : 0;
  // A beta(1,1) prior prevents one lucky event from dominating long history.
  return (p + 1) / (p + n + 2);
}

function freshness(record, nowMs) {
  if (finite(record.freshness)) return clamp(record.freshness);
  if (record.type === 'decision' || record.type === 'constraint') return 1;
  const date = record.last_verified_at || record.lastVerifiedAt || record.last_scored_at
    || record.updated_at || record.created_at;
  const at = Date.parse(String(date || ''));
  if (!Number.isFinite(at)) return 0.5;
  const ageDays = Math.max(0, (nowMs - at) / 86400000);
  const halfLife = record.type === 'fact' ? 45 : 90;
  return clamp(Math.exp(-Math.LN2 * ageDays / halfLife));
}

// Metadata is optional and never contributes to the base eligibility score.
// 规格 L138 冻结：标签不参与 rank 排序；boost 字段只读观测，恒为 0。
// tag_matches 仍保留为宿主可读的命中归因，但不影响排序、预算或门槛。
function tags(value) {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : [];
  return [...new Set(values.filter((tag) => typeof tag === 'string'
    && tag.length <= 128 && /^[a-z0-9][a-z0-9_-]*(:[a-z0-9][a-z0-9_.-]*)?$/.test(tag)))];
}

function tagSignals(record, task, base) {
  const requested = tags(isObject(task) ? task.tags : undefined);
  const query = (typeof task === 'string' ? task : isObject(task)
    ? TASK_TEXT_FIELDS.map((key) => typeof task[key] === 'string' ? task[key] : '').join('\n') : '').toLowerCase();
  const pairs = /[a-z0-9][a-z0-9_-]*[:=][a-z0-9][a-z0-9_.-]*/g;
  const queryTags = new Set((query.match(pairs) || []).map((tag) => tag.replace('=', ':')));
  const recordTags = tags(record.tags);
  const matched = recordTags.filter((tag) => requested.includes(tag)).length;
  const queryMatched = recordTags.filter((tag) => queryTags.has(tag)).length;
  // 只读观测：命中计数保留给 audit，不改变排序。boost 恒为 0，
  // 避免任何「标签加权改变 rank」的回归路径。
  return { matched, queryMatched,
    totalMatched: recordTags.filter((tag) => requested.includes(tag) || queryTags.has(tag)).length, boost: 0 };
}

function metrics(record, task, nowMs, rel) {
  const confidence = finite(record.confidence)
    ? clamp(record.confidence)
    : projectedRatio(record.positive, record.negative);
  const utility = finite(record.utility)
    ? clamp(record.utility)
    : projectedRatio(record.positive, record.negative);
  const fresh = freshness(record, nowMs);
  // Relevance is intentionally the dominant term; it cannot be rescued by a
  // high historical score because zero-relevance candidates are filtered.
  const tag = tagSignals(record, task, rel);
  // 规格 L138：tag.boost 不参与 rank，保留 rel/confidence/utility/freshness 的既有权重。
  const rank = rel.score * 0.55 + confidence * 0.2 + utility * 0.15 + fresh * 0.1;
  return { ...rel, confidence, utility, freshness: fresh, rank, tag };
}

function estimateTokens(text) {
  // Conservative deterministic upper bound for environments without a tokenizer.
  return Math.ceil(String(text || '').length / 3);
}

function contextLine(record) {
  const label = TYPE_LABEL[record.type] || String(record.type || '记忆');
  return `[${record.id}][${label}] ${record.content}`;
}

function countReason(excluded, reason) {
  excluded[reason] = (excluded[reason] || 0) + 1;
}

function safeRecord(record, calculated) {
  const source = {
    kind: 'memory-store',
    evidence_events: integer(record.event_count) && record.event_count >= 0 ? record.event_count : 0,
  };
  if (typeof record.last_scored_at === 'string' && record.last_scored_at) source.last_scored_at = record.last_scored_at;
  return Object.freeze({
    id: String(record.id), type: String(record.type), type_label: TYPE_LABEL[record.type] || String(record.type),
    status: 'active', group: record.group ?? null, content: String(record.content).trim(),
    ...(tags(record.tags).length ? { tags: Object.freeze(tags(record.tags)) } : {}),
    record_version: typeof record.record_version === 'string' ? record.record_version : undefined,
    confidence: calculated.confidence, utility: calculated.utility, freshness: calculated.freshness,
    relevance: calculated.score, source_summary: source,
  });
}

/**
 * Select bounded context records. The returned audit never contains record
 * content or arbitrary input fields.
 */
function selectMemoryContext(records, options = {}, task = {}, now = Date.now()) {
  const config = normaliseRetrievalOptions(options);
  const excluded = {};
  const sourceRecords = Array.isArray(records) ? records : [];
  const audit = {
    strategy_version: RETRIEVAL_VERSION, mode: config.load_mode,
    candidate_count: sourceRecords.length, eligible_count: 0, selected_count: 0,
    estimated_tokens: 0, max_context_tokens: config.max_context_tokens, max_records: config.max_records,
    excluded, excluded_reason_counts: excluded,
    diversity: { groups: 0, max_per_group: null }, selected_ids: [],
  };
  if (config.load_mode === 'off') {
    for (const record of sourceRecords) countReason(excluded, record?.status === 'review' || record?.status === 'disabled' ? `status-${record.status}` : 'policy-off');
    return { records: [], memoryContext: '', audit };
  }

  const candidates = rankedCandidates(sourceRecords, config, task, now, excluded);
  audit.eligible_count = candidates.length;

  const groups = new Map();
  for (const candidate of candidates) {
    const key = candidate.record.group || '__ungrouped__';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }
  audit.diversity.groups = groups.size;
  const maxPerGroup = groups.size > 1 ? Math.max(1, Math.ceil(config.max_records / Math.min(groups.size, 3))) : config.max_records;
  audit.diversity.max_per_group = maxPerGroup;
  const selected = [];
  const groupCounts = new Map();
  let estimated = 0;
  let progress = true;
  while (selected.length < config.max_records && progress) {
    progress = false;
    for (const [group, list] of groups) {
      if (selected.length >= config.max_records) break;
      if ((groupCounts.get(group) || 0) >= maxPerGroup) {
        while (list.length && list[0].__seen) list.shift();
        continue;
      }
      const candidate = list.find((item) => !item.__seen);
      if (!candidate) continue;
      candidate.__seen = true;
      const addTokens = estimateTokens(selected.length ? `${candidate.line}\n\n` : candidate.line);
      if (estimated + addTokens > config.max_context_tokens) { countReason(excluded, 'budget'); continue; }
      selected.push(candidate); estimated += addTokens;
      groupCounts.set(group, (groupCounts.get(group) || 0) + 1);
      progress = true;
    }
  }
  for (const candidate of candidates) {
    if (!candidate.__seen) {
      const group = candidate.record.group || '__ungrouped__';
      if ((groupCounts.get(group) || 0) >= maxPerGroup && groups.size > 1) countReason(excluded, 'diversity-cap');
      else countReason(excluded, 'budget');
    }
  }
  audit.selected_count = selected.length;
  audit.estimated_tokens = estimated;
  const output = selected.map(({ record, calculated }) => safeRecord(record, calculated));
  audit.selected_ids = output.map((item) => item.id);
  // Optional numeric-only attribution, in selected_ids order. Omit it entirely
  // for legacy inputs so existing body-free audit snapshots remain identical.
  if (sourceRecords.some((record) => tags(record?.tags).length)) {
    audit.tag_matches = selected.map(({ calculated: { tag } }) => ({
      matched: tag.totalMatched, task: tag.matched, query_pair: tag.queryMatched,
      boost: tag.boost,
    }));
  }
  return { records: output, memoryContext: selected.map((candidate) => candidate.line).join('\n\n'), audit };
}

function rankedCandidates(sourceRecords, config, task, now, excluded, relevanceText) {
  const relevance = compileQuery(relevanceText ?? taskText(task));
  const candidates = [];
  for (const record of sourceRecords) {
    if (!isObject(record) || !record.id || !record.type || typeof record.content !== 'string' || !record.content.trim()) {
      countReason(excluded, 'invalid-record'); continue;
    }
    if (record.status !== 'active') { countReason(excluded, `status-${record.status || 'unknown'}`); continue; }
    const calculated = metrics(record, task, now, relevance(record));
    if (config.load_mode === 'relevant' && calculated.hasTask && calculated.score <= 0) { countReason(excluded, 'low-relevance'); continue; }
    if (calculated.confidence < config.min_confidence) { countReason(excluded, 'low-confidence'); continue; }
    if (calculated.utility < config.min_utility) { countReason(excluded, 'low-utility'); continue; }
    if (calculated.freshness < config.min_freshness) { countReason(excluded, 'stale'); continue; }
    candidates.push({ record, calculated, line: contextLine(record) });
  }
  return candidates.sort((a, b) => b.calculated.rank - a.calculated.rank || String(a.record.id).localeCompare(String(b.record.id)));
}

// 自动交付采用保守的句面证据；不确定的自然语言仍可通过候选简表定位。
// 定义问句分三支命名捕获，便于按语言分支取主体，避免英文疑问词被当成主体。
const DEFINITION_QUERY = /^(?:什么(?:叫|是)\s*(?<zhLead>.+?)|(?<zhTail>.+?)\s*(?:是什么|指什么|是什么意思|的定义(?:是什么)?)|(?:what(?:'s|\s+is|\s+are)?|define|definition\s+of)\s+(?<en>.+?))[?？。.!！\s]*$/iu;
const DEFINITION_CLAIM = /^\s*(?:[:：]\s*|(?:并非|不是|不指|is\s+not\b|does\s+not\s+mean\b)\s*|(?:是|指的是|指|代表|用于|is\b|are\b|means\b|refers to\b)\s*)(.+)/iu;
const INCIDENT = /(?:报(?:错)?|错误|故障|失败|超时|连不上|异常|崩溃|卡住|error|fail(?:ed|ure)?|timeout|not working|crash)/iu;
const ACTION = /(?:先|核对|检查|确认|验证|查看|排查|不要|应|可(?:以|能)|因为|导致|则|若|如果|需要|须|建议|通过|表示|说明|不(?:能|代表)|check|verify|inspect|requires?|caus(?:es|ed)|means|should|try|restart|use|avoid)/iu;
const NEXT_STEP = /(?:先|核对|检查|确认|验证|查看|排查|不要|需要|须|建议|check|verify|inspect|requires?|should|try|restart|use|avoid)/iu;
const SCOPE = /(?:^|\s|[，,;；])(?:仅适用(?:于)?|只适用(?:于)?|适用(?:环境|版本)|仅限|only (?:on|in))\s*[:：]?\s*([^\s，,;；。]+)/iu;
const VERSION_TOKEN = /\bv?\d+(?:\.\d+)+\b/giu;
const ENV_TOKEN = /生产环境|测试环境|预发环境|开发环境|\b(?:prod(?:uction)?|staging|development)\b/giu;
const REPLACEMENT = /(?:取代|替代|替换|supersedes?|replaces?)\s*[#[]?(\d{4,})|(?:已)?被\s*[#[]?(\d{4,})\]?\s*(?:取代|替代|替换)|superseded by\s*[#[]?(\d{4,})/giu;

const plain = (text) => text.replace(/^(?:\[[^\]\n]+=[^\]\n]+\]\s*)+/u, '').replace(/[`*]/gu, '').normalize('NFKC').toLowerCase().trim();
const escapePattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tokenPattern = (value) => new RegExp(`(?<![a-z0-9_.-])${escapePattern(value)}(?![a-z0-9_.-])`, 'iu');
const normalizedClaim = (text) => text.replace(/\[[^\]]+\]\([^)]*\)/gu, '').replace(/[\p{P}\p{Z}\s]+/gu, '');
const identifiers = (text) => (text.match(/[a-z0-9_]+(?:[.-][a-z0-9_]+)*/giu) || [])
  .filter((word) => !/^(?:what|the|is|are|on|in|for|at|with|and|how|why|to|a|an|error|failed|failure|timeout|crash)$/iu.test(word));

function applies(query, body) {
  const scope = body.match(SCOPE)?.[1];
  if (scope && !tokenPattern(scope).test(query)) return false;
  for (const expression of [VERSION_TOKEN, ENV_TOKEN]) {
    const requested = query.match(expression);
    const stated = body.match(expression);
    if (requested?.length && stated?.length && !requested.some((value) => stated.includes(value))) return false;
  }
  return true;
}

function supersededIds(candidates) {
  const existing = new Set(candidates.map(({ record }) => String(record.id)));
  const old = new Set();
  for (const { record } of candidates) {
    for (const [, replaces, replacedBy, english] of plain(record.content).matchAll(REPLACEMENT)) {
      if (replaces && replaces !== record.id && existing.has(replaces)) old.add(replaces);
      if ((replacedBy || english) !== record.id && existing.has(replacedBy || english)) old.add(record.id);
    }
  }
  return old;
}

function definitionEvidence(subject, body) {
  const start = new RegExp(`^(?:在[^，,:：]{1,24}[，,:：]\\s*)?(?:${escapePattern(subject)})\\s*`, 'iu');
  const match = body.match(start);
  if (!match) return null;
  const definition = body.slice(match[0].length).match(DEFINITION_CLAIM);
  if (!definition) return null;
  const [sentence, predicate] = definition;
  const claim = normalizedClaim(predicate.split(/[。；;]|，(?:用于|可|支持)|,\s+(?:which|used)/iu)[0]);
  if (!claim) return null;
  return { claim, negative: /^(?:并非|不是|不指|is\s+not\b|does\s+not\s+mean\b)/iu.test(sentence.trim()) };
}

function incidentEvidence(query, body) {
  const ids = identifiers(query);
  const codes = ids.filter((id) => /^(?:[45]\d\d|e[a-z][a-z0-9_]+|[a-z]+[-_]\d+)$/iu.test(id));
  const subjects = ids.filter((id) => !codes.includes(id));
  if (!subjects.every((id) => tokenPattern(id).test(body)) || !codes.every((code) => tokenPattern(code).test(body))) return null;
  const symptoms = query.match(/连不上|超时|失败|崩溃|卡住|拒绝连接|断连|timeout|crash/giu) || [];
  if (!codes.length && symptoms.length && !symptoms.some((symptom) => body.includes(symptom))) return null;
  if (!codes.length && !symptoms.length && !INCIDENT.test(body)) return null;
  if (!subjects.length && !codes.length && compileQuery(query)({ content: body }).score < 0.6) return null;
  const clause = body.split(/[。；;\n]/u).find((part) => NEXT_STEP.test(part))
    || body.split(/[。；;\n]/u).find((part) => ACTION.test(part));
  if (!clause) return null;
  const marker = clause.match(/(?:不要|不应|禁止|不得|do not|never|avoid|应(?:当|先)?|需要|必须|先|should|must)\s*(.{2,})/iu);
  const actionText = marker?.[1] || clause;
  const claim = normalizedClaim(actionText.split(/[，,：:]|\s+(?:because|before|after)\b/iu)[0]);
  if (!claim) return null;
  return { claim, negative: /^(?:不要|不应|禁止|不得|do not|never|avoid)/iu.test(marker?.[0] || '') };
}

function equivalentClaim(a, b) {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.includes(short);
}

// --list 的线索长度上限（Unicode 码点），省略必须标明。
const EXCERPT_LIMIT = 60;
const excerptOf = (content) => {
  const chars = [...String(content ?? '')];
  return chars.length <= EXCERPT_LIMIT ? chars.join('') : `${chars.slice(0, EXCERPT_LIMIT - 1).join('')}…`;
};

function selectLeanMemoryContext(records, options = {}, task = {}, now = Date.now()) {
  const config = normaliseRetrievalOptions(options);
  if (config.load_mode === 'off') return { records: [], candidates: [], status: 'skipped' };
  const query = plain(taskText(task));
  const definition = query.match(DEFINITION_QUERY);
  const subject = (definition?.groups?.zhLead || definition?.groups?.zhTail || definition?.groups?.en || '')
    .trim().replace(/^(?:请问|the\s+)/iu, '');
  // 强命中以主体为焦点打分：英文疑问词（what/define）不进入相关性分母，
  // 否则「What is X」会因为疑问词拉低主体得分而被当成弱命中。
  const focus = subject || query;
  const ranked = rankedCandidates(Array.isArray(records) ? records : [], config, task, now, {}, focus);
  const toRecord = ({ record }) => ({ id: String(record.id), type_label: TYPE_LABEL[record.type] || record.type,
    content: record.content, positive: record.positive || 0, negative: record.negative || 0 });
  const candidates = ranked.filter(({ calculated }) => calculated.score > 0)
    .map(({ record }) => ({ id: String(record.id), type_label: TYPE_LABEL[record.type] || record.type,
      excerpt: excerptOf(record.content) }));
  const incident = INCIDENT.test(query) || /\b[45]\d\d\b/u.test(query);
  const applicable = ranked.filter(({ record, calculated }) => calculated.score > 0 && applies(query, plain(record.content)));
  const old = supersededIds(applicable);
  const strong = applicable.flatMap((candidate) => {
    if (old.has(candidate.record.id)) return [];
    const body = plain(candidate.record.content);
    const evidence = subject ? definitionEvidence(subject, body) : incident ? incidentEvidence(query, body) : null;
    return evidence ? [{ candidate, ...evidence }] : null;
  }).filter(Boolean);
  // 冲突须在任何排名裁剪或预算之前检查。同一主张的正负相反，或同一术语
  // 出现不能判为同义的肯定定义，都留给宿主定向核实。
  for (const [i, a] of strong.entries()) {
    if (strong.slice(i + 1).some((b) => {
      const same = equivalentClaim(a.claim, b.claim);
      return same ? a.negative !== b.negative : Boolean(subject && !a.negative && !b.negative);
    })) return { records: [], candidates, status: 'conflict' };
  }

  const selected = [];
  let size = 0;
  for (const item of strong) {
    if (subject && item.negative) continue;
    if (selected.some((prev) => equivalentClaim(prev.claim, item.claim))) continue;
    const length = [...item.candidate.record.content].length;
    if (selected.length && size + length > 800) continue;
    selected.push(item);
    size += length;
    if (subject || selected.length >= 5 || size >= 800) break;
  }
  return { records: selected.map(({ candidate }) => toRecord(candidate)), candidates,
    status: selected.length ? 'ok' : candidates.length ? 'weak' : 'no-hit' };
}

const retrieveMemoryContext = selectMemoryContext;
const estimateTokenCount = estimateTokens;
const validateRetrievalConfig = normaliseRetrievalOptions;



  return { RETRIEVAL_VERSION, DEFAULT_RETRIEVAL, normaliseRetrievalOptions, parseStructuredStore, estimateTokens, selectMemoryContext, selectLeanMemoryContext, retrieveMemoryContext, estimateTokenCount, validateRetrievalConfig };
};

const wikirecallFactory = (deps, fs, path) => {
  const { selectDataRoot } = deps;
// 只读 Wiki 召回 seam（工单 06）。
//
// 职责：从短判断末尾解析至多一个 Markdown 链接，按相对记忆正文（memory.md）
// 规则解析实际目标（含符号链接 realpath）；项目外或远程目标未经授权不跟随，
// 说明原因并回退到可用索引。本模块零写入、零网络、不执行任何历史步骤。
//
// 读取边界（规格 §4）：
//   - 短判断独立可读；末尾链接是可选项，无合适页则不附。
//   - 解析实际目标后核对项目边界；断链不自动修，改用替代页须核实主题。
//   - 历史步骤不授权执行；本模块只产出「去哪读、为什么」的只读线索。



/** 短判断末尾的 Markdown 链接语法：[text](target)，容忍尾部标点与空白。 */
const MD_LINK = /\[([^\]]+)\]\(([^)\s]+)\)(?:[。.!?！？,，;；:\s]*)$/;

/**
 * 提取短判断末尾至多一个 Markdown 链接。
 * 返回 { link, text, remainder } 或 null（无链接）。
 */
function extractWikiLink(content) {
  const text = String(content ?? '');
  const match = text.match(MD_LINK);
  if (!match) return null;
  return { link: match[2], text: match[1], remainder: text.slice(0, match.index).trim() };
}

/**
 * 解析记忆正文里相对路径链接的实际目标（含符号链接 realpath）。
 *
 * 工单 13 原生 Wiki 边界（spec §0.1/§4）：可跟随目标的词法路径与物理
 * （realpath）位置都必须落在固定 Wiki 根 `<所选库目录>/wiki/`（工单 14 跟随
 * 单槽选址（4.0.0）：固定根 .psm/wiki/）
 * 内，且同时落在项目根内。allowOutside 仅保留兼容签名，不再放行任何
 * 越出 Wiki 根或项目根的目标——原生 Wiki 边界不可被调用方授权绕开。
 * 返回 { followable, reason, realTarget, insideProject }；不可跟随
 * 时 followable=false，realTarget 恒为 null。
 */
function resolveWikiLink(memoryPath, link, options = {}) {
  const base = path.dirname(path.resolve(String(memoryPath || '')));
  const raw = String(link ?? '').trim();

  // 远程目标（含协议前缀与协议相对 //host）一律不本地解析，须显式授权。
  const remote = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) || raw.startsWith('//');
  if (remote) {
    return { followable: false, reason: '远程 Wiki 链接未经授权，不跟随；请改用项目内索引。', realTarget: null, insideProject: false };
  }

  const projectRootResolved = path.resolve(options.projectRoot || base);
  // 固定 Wiki 根（工单 13/14）：跟随统一选址——新库 .psm/wiki/，沿用旧库
  // .psm/wiki/；词法包含性基准。
  const wikiRootLexical = path.resolve(selectDataRoot(projectRootResolved).dir, 'wiki');

  const resolved = path.resolve(base, raw);
  const rel = path.relative(projectRootResolved, resolved);
  const lexicallyOutsideProject = rel.startsWith('..') || path.isAbsolute(rel);
  const relWiki = path.relative(wikiRootLexical, resolved);
  const lexicallyOutsideWiki = relWiki.startsWith('..') || path.isAbsolute(relWiki);

  if (lexicallyOutsideWiki || (lexicallyOutsideProject && options.allowOutside !== true)) {
    return {
      followable: false,
      reason: lexicallyOutsideWiki
        ? '链接目标不在固定 Wiki 根内（' + relWiki + '）：原生 Wiki 只读所选库目录 wiki/ 下的页；不跟随，回退到固定索引。'
        : '链接目标在项目外（' + rel + '），未经项目规则或用户明确允许，不跟随；回退到项目内索引。',
      realTarget: null,
      insideProject: !lexicallyOutsideProject,
      outsideTarget: lexicallyOutsideWiki ? relWiki : rel,
    };
  }

  // 本地存在性检查 + realpath（跟随符号链接），不存在按断链处理。
  let real = null;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    return { followable: false, reason: '链接目标不存在（断链）：' + raw, realTarget: null, insideProject: !lexicallyOutsideProject, outsideTarget: lexicallyOutsideProject ? rel : null };
  }
  // 物理（realpath）包含性：符号链接可能把读取引出项目根或固定 Wiki 根，
  // 两个物理边界都强制，授权位不放行（工单 13）。
  const relReal = path.relative(projectRootResolved, real);
  const realOutsideProject = relReal.startsWith('..') || path.isAbsolute(relReal);
  const relRealWiki = path.relative(wikiRootLexical, real);
  const realOutsideWiki = relRealWiki.startsWith('..') || path.isAbsolute(relRealWiki);
  if (realOutsideProject && options.allowOutside !== true) {
    return {
      followable: false,
      reason: '符号链接解析后指向项目外（' + relReal + '），未经授权不跟随。',
      realTarget: null,
      insideProject: false,
      outsideTarget: relReal,
      escapedViaSymlink: true,
    };
  }
  if (realOutsideWiki) {
    return {
      followable: false,
      reason: '符号链接解析后越出固定 Wiki 根（' + relRealWiki + '）：原生 Wiki 物理边界同样强制，不跟随。',
      realTarget: null,
      insideProject: !realOutsideProject,
      outsideTarget: relRealWiki,
      escapedViaSymlink: true,
    };
  }
  // 只对常规文件交付页线索：目录、设备等特殊文件不是可读页。
  let stat = null;
  try {
    stat = fs.statSync(real);
  } catch {
    return { followable: false, reason: '链接目标状态不可读：' + raw, realTarget: null, insideProject: !realOutsideProject, outsideTarget: realOutsideProject ? relReal : null };
  }
  if (!stat.isFile()) {
    return {
      followable: false,
      reason: '链接目标不是常规文件（目录或其他特殊文件）：' + raw,
      realTarget: null,
      insideProject: !realOutsideProject,
      outsideTarget: realOutsideProject ? relReal : null,
    };
  }
  // insideProject 如实反映真实目标位置；原生 Wiki 下可跟随目标必然在项目内。
  return { followable: true, reason: null, realTarget: real, insideProject: true, outsideTarget: null };
}

/**
 * 从索引中解析替代页：不自动修链接，仅核实主题后返回候选真实路径。
 * entries: [{ label, path }]（项目内相对路径），memoryPath 用于相对解析。
 */
function resolveAlternatePage(memoryPath, entries, { projectRoot } = {}) {
  for (const entry of entries || []) {
    const r = resolveWikiLink(memoryPath, entry.path, { projectRoot });
    if (r.followable) return { ...r, label: entry.label };
  }
  return null;
}

/** 只读读取页内容；读不到返回空串，不抛错、不写。 */
function safeRead(absPath) {
  try { return fs.readFileSync(absPath, 'utf8'); } catch { return ''; }
}

/**
 * 组装任务召回的只读 Wiki 线索（不加载页正文进短判断上下文）。
 *
 * need: 'short'（默认，短判断够用不读 Wiki）| 'procedure'（直达相关页）
 *     | 'major-change'（生产/数据/权限等重大变更：查索引并核对取代记录）。
 * 返回 { need, usedWiki, judgments, pages, index, supersession, ... }：
 *   - judgments: 每条短判断及其末尾链接（至多解析一个）；
 *   - pages: 直达页线索（真实路径 + executionAuthorized:false，历史步骤不授权执行）；
 *   - index: 索引候选（重大变更或链接不可跟随时定位）；
 *   - supersession: 页内取代记录线索（不自动改写链接、不自动换页）。
 * 永不执行历史步骤、永不写入。
 */
function buildWikiRecall({ memoryPath, records, projectRoot, need = 'short', allowOutside = false, skipped = false, declaredEntry = null, readPage = safeRead } = {}) {
  const judgments = [];
  let linkTarget = null;
  // --no-load 硬零 Wiki 工作：不解析判断、不查索引，任何 need 都不产生文件系统读取。
  if (skipped !== true) {
    for (const record of records || []) {
      const content = String(record?.content ?? record?.body ?? '');
      const parsed = extractWikiLink(content);
      judgments.push({
        id: record?.id ?? null, content,
        link: parsed ? parsed.link : null, linkText: parsed ? parsed.text : null,
      });
      if (parsed && !linkTarget) linkTarget = parsed;
    }
  }
  const result = { need, usedWiki: false, judgments, pages: [], index: null, supersession: null };
  if (skipped === true) {
    result.skipped = true;
    return result;
  }
  const memoryDirResolved = path.dirname(path.resolve(String(memoryPath || '')));
  const findIndex = () => locateWikiIndex(projectRoot, { memoryDir: memoryDirResolved, declaredEntry });
  if (need === 'short') return result; // 短判断独立可读：不查索引、不展开页
  if (!linkTarget) {
    // 无合适链接：不猜项目外路径；procedure/major-change 都需要 Wiki，回退索引。
    result.stop = 'no-link';
    result.index = findIndex();
    return result;
  }
  const resolution = resolveWikiLink(memoryPath, linkTarget.link, { projectRoot, allowOutside });
  if (!resolution.followable) {
    // 断链/越界/远程：说明原因，回退到可用索引，不自动修链接。
    result.stop = 'unresolved-link';
    result.reason = resolution.reason;
    result.index = findIndex();
    return result;
  }
  result.usedWiki = true;
  result.pages.push({
    label: linkTarget.text,
    link: linkTarget.link,
    realTarget: resolution.realTarget,
    executionAuthorized: false,
    note: '历史记录：只读适用环境、步骤与版本依据；历史步骤不授权执行，现场前提须单独核实。',
  });
  if (need === 'major-change') {
    // 重大变更即使已有直达页也查索引，核对取代记录、回退条件与现场。
    result.index = findIndex();
    const superseded = readPage(resolution.realTarget)?.match(/被\s*\[([^\]]+)\]\(([^)]+)\)\s*取代/);
    if (superseded) {
      result.supersession = {
        label: superseded[1], target: superseded[2],
        note: '直达页存在取代记录：先核对索引、环境与取代关系再决定采用哪一版；不自动换页、不自动改写链接。',
      };
    }
  }
  return result;
}

/**
 * 定位 Wiki 索引（工单 13，spec §0.1/§4）：唯一自动入口是固定根
 * `<projectRoot>/.psm/wiki/index.md`。候选按真实路径交付前
 * 核对物理包含（项目根与固定 Wiki 根）并确认是常规文件；目录、符号链接到
 * 目录等非常规条目不交付。不再探测项目声明入口、共享 WIKI.md 等旧位置；
 * 不扫整库。返回按优先级排序的候选真实路径数组（至多一个）。
 */
function locateWikiIndex(projectRoot, { memoryDir, declaredEntry } = {}) {
  const root = path.resolve(projectRoot || process.cwd());
  // 固定 Wiki 根跟随统一选址（工单 14）：新库 .psm/wiki/，沿用旧库
  // .psm/wiki/。
  const wikiRoot = path.resolve(selectDataRoot(root).dir, 'wiki');
  const candidates = [];
  const push = (absPath) => {
    try {
      const real = fs.realpathSync(absPath);
      // 双重物理包含：索引必须落在项目根内且落在固定 Wiki 根内。
      const rel = path.relative(root, real);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return;
      const relWiki = path.relative(wikiRoot, real);
      if (relWiki.startsWith('..') || path.isAbsolute(relWiki)) return;
      // 索引候选只交付常规文件：目录占位、特殊文件不给宿主当文件读。
      if (!fs.statSync(real).isFile()) return;
      if (!candidates.includes(real)) candidates.push(real);
    } catch { /* 不存在或不可读则跳过 */ }
  };
  // 唯一自动入口：固定根 wiki/index.md；不存在或非常规文件时候选为空。
  // memoryDir / declaredEntry 参数保留兼容宿主调用签名，工单 13 起不再使用。
  void memoryDir; void declaredEntry;
  push(path.join(wikiRoot, 'index.md'));
  return candidates;
}

  return { extractWikiLink, resolveWikiLink, resolveAlternatePage, buildWikiRecall, locateWikiIndex };
};

const wikiioFactory = (deps, fs, path) => {
  const { dataRootIdentity, selectDataRoot } = deps;
// 项目内缺省 Wiki 落盘 IO（工单 09，原生 Wiki 契约，spec §0.1/§3.1/§5）。
//
// 固定根：<所选库目录>/wiki/，唯一自动索引 index.md；
// 库目录由单槽选址决定（4.0.0）：固定为 .psm/wiki/。
// 只由 PSM 管理，不查找、不迁移、不采纳任何旧共享 Wiki 位置。
//
// 安全契约（HC 门禁）：
//   1. 首写创建：固定根目录与 index.md 只在首次确认页写入时创建；预览、
//      校验、未确认、只选短判断零创建（resolveInside 只读、不 mkdir）。
//   2. 物理包含性：所有路径限固定根内；绝对路径、.. 穿越、绝对盘符一律
//      拒绝；现存父链 realpath 核对不逃出固定根（junction/符号链接越界拒绝）；
//      已存在目标必须是普通文件（目录/设备拒绝）。
//   3. 真执行真回读：授权索引更新与定点修补在一次原子提交里落盘
//      （临时文件 + rename），写后回读逐行核对；正文回读逐字节比对。
//   4. retryIndexOnly 重试轮：只执行授权索引提交，绝不重写页面正文。
//   5. 现场报告：verifyWikiPage 返回 exists/current（现场正文）与
//      indexText（现场索引全文），供并发守卫与按现状重预览取基准。



/** 目标比较：Windows 下路径大小写不敏感，其余按字节比较。 */
function sameTarget(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/** 越界/非普通文件/选址缺失统一错误。 */
const refuse = (message) => { const e = new Error(message); e.name = 'WikiIoRefused'; throw e; };

/** 固定索引体积上限（64 KiB）：超限整次拒绝，不截断。 */
const INDEX_MAX_BYTES = 64 * 1024;

/**
 * 解析 rel 为固定 Wiki 根内的绝对路径，并做物理包含性检查：
 * 从 rel 的最近现存祖先起 realpath，核对真实位置仍在固定根内。
 * 返回 { abs, real }；越界、链接逃逸、非普通文件一律 WikiIoRefused。
 */
function resolveInsideWikiRoot(wikiRootAbs, rel, { mustBeFile = false } = {}) {
  const raw = String(rel ?? '');
  if (!raw.trim()) refuse('Wiki 路径不能为空');
  if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) refuse(`Wiki 路径越出固定 Wiki 根（绝对路径）: ${raw}`);
  const abs = path.resolve(wikiRootAbs, raw);
  const relToRoot = path.relative(wikiRootAbs, abs);
  if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    refuse(`Wiki 路径越出固定 Wiki 根: ${raw}`);
  }
  // 最近现存父链 realpath：从 abs 往上找到第一个现存节点，realpath 后核对
  // 包含性（junction/符号链接可能把子树引出固定根）。
  let anchor = abs;
  while (!fs.existsSync(anchor)) {
    const parent = path.dirname(anchor);
    if (parent === anchor) refuse(`Wiki 路径无法解析（驱动器根不存在）: ${raw}`);
    anchor = parent;
  }
  let real;
  try {
    real = fs.realpathSync(anchor);
  } catch {
    refuse(`Wiki 路径真实位置不可读: ${raw}`);
  }
  if (anchor !== abs) real = path.join(real, path.relative(anchor, abs));
  const realRel = path.relative(wikiRootAbs, real);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    refuse(`Wiki 路径经符号链接解析后越出固定 Wiki 根: ${raw} → ${real}`);
  }
  // 目标本身若已存在：必须是普通文件（目录、设备等拒绝）。
  let stat = null;
  try {
    stat = fs.statSync(real);
  } catch {
    stat = null; // 不存在 → 写入时新建
  }
  if (stat && !stat.isFile()) refuse(`Wiki 目标不是常规文件（目录或其他特殊文件）: ${raw}`);
  if (mustBeFile && !stat) refuse(`Wiki 目标不存在: ${raw}`);
  return { abs, real };
}

/** 索引行：按 '\n' 切分，末尾换行不算一行。 */
function indexLines(text) {
  if (text === null || text === undefined) return [];
  const lines = String(text).split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * 整行判定：去首尾空白后完全相同才算同一行。
 * 绝不按子串判定——短行被长行包含时，两者是不同的行。
 */
function sameLine(line, snippet) {
  return String(line ?? '').trim() === String(snippet ?? '').trim();
}

/**
 * 读现场索引全文。
 * 只有 ENOENT（确实不存在）算「不存在」返回 null；其它错误（权限、目录、
 * 读取失败等）一律拒绝——不得把读不出来的索引当成空索引覆盖掉。
 */
function readIndexText(wikiRootAbs) {
  const { real } = resolveInsideWikiRoot(wikiRootAbs, 'index.md');
  try {
    return fs.readFileSync(real, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    refuse(`固定索引读取失败，拒绝在未知内容上写入: ${error && error.message ? error.message : String(error)}`);
  }
}

/** 校验索引更新只落在固定索引 index.md 上。 */
function assertFixedIndexPath(wikiRootAbs, rawPath) {
  if (path.resolve(wikiRootAbs, String(rawPath ?? '')) !== path.join(wikiRootAbs, 'index.md')) {
    refuse(`索引更新路径越出固定索引（只允许 index.md，且不得穿越根外）: ${rawPath}`);
  }
}

// 旧提案允许一段包含多行；按整行判重，避免短行被长行包含时漏收录。
function planIndexChanges(current, updates, removals) {
  let lines = indexLines(current);
  const existing = new Set(lines.map(line => line.trim()));
  for (const { path: target, snippet } of updates) {
    if (!snippet?.trim()) refuse(`索引更新缺少 snippet: ${target}`);
    for (const line of snippet.split(/\r?\n/)) {
      const key = line.trim();
      if (!key || existing.has(key)) continue;
      lines.push(line);
      existing.add(key);
    }
  }
  for (const { snippet, keep = 1 } of removals) {
    let count = 0;
    lines = lines.filter(line => !sameLine(line, snippet) || ++count <= keep);
  }
  const trailing = current === null || current.endsWith('\n');
  const body = lines.length ? lines.join('\n') + (trailing ? '\n' : '') : '';
  if (Buffer.byteLength(body, 'utf8') > INDEX_MAX_BYTES) refuse('固定索引超过 64 KiB 上限；未写入');
  return body;
}

// 在预览和执行时使用同一份计划，先检查整份提案，再写正文。
function prepareIndex(wikiRootAbs, page) {
  const { indexUpdates = [], indexRemovals = [] } = page;
  if (!indexUpdates.length && !indexRemovals.length) return null;
  for (const u of indexUpdates) assertFixedIndexPath(wikiRootAbs, u.path);
  const { real, abs } = resolveInsideWikiRoot(wikiRootAbs, 'index.md');
  if (!sameTarget(real, abs)) refuse('Wiki 固定索引不能指向其他文件');
  const current = readIndexText(wikiRootAbs);
  if (page.expectedIndex !== undefined && current !== page.expectedIndex) {
    throw Error('PSM_CONFLICT: 固定索引已变化；请重新预览');
  }
  return { current, body: planIndexChanges(current, indexUpdates, indexRemovals) };
}

function commitIndex(wikiRootAbs, plan) {
  if (!plan || plan.body === (plan.current ?? '')) return;
  const { body, current } = plan;
  const { real, abs } = resolveInsideWikiRoot(wikiRootAbs, 'index.md');
  if (!sameTarget(real, abs) || readIndexText(wikiRootAbs) !== current) {
    throw Error('PSM_CONFLICT: 固定索引已变化；请重新预览');
  }
  const tmp = `${real}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, body, { encoding: 'utf8', flag: 'wx' });
  try {
    fs.renameSync(tmp, real);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 保留实际提交错误 */ }
    throw error;
  }
  const readBack = fs.readFileSync(real, 'utf8');
  if (readBack !== body) refuse('固定索引写入后回读未通过');
}

/**
 * 构造项目内缺省 Wiki IO（固定根 .psm/wiki/）。见模块头
 * 注释的安全契约。首写创建由 applyWikiPage 的 mkdir 承担（只在确认写入
 * 路径上发生）；resolveInside/verifyWikiPath 均只读、零创建。
 */
function defaultWikiIo(projectRoot, { expectedRoot } = {}) {
  const root = path.resolve(String(projectRoot || ''));
  const base = expectedRoot ? JSON.parse(expectedRoot)[0] : selectDataRoot(root).dir;
  const wikiRootAbs = path.join(base, 'wiki');
  const checkRoot = () => {
    if (expectedRoot && dataRootIdentity(root) !== expectedRoot) refuse('所选库目录已变化，须重新预览并确认');
  };
  return {
    async applyWikiPage(page) {
      checkRoot();
      const target = resolveInsideWikiRoot(wikiRootAbs, page.path);
      if (!sameTarget(target.real, target.abs)) refuse('Wiki 页面不能指向其他文件');
      const plan = prepareIndex(wikiRootAbs, page);
      if (page.retryIndexOnly) {
        const before = fs.readFileSync(target.real, 'utf8');
        if (before !== String(page.content)) refuse('重试前正文与批准内容不符；不补索引，须重新预览');
        commitIndex(wikiRootAbs, plan);
        return { ok: true, indexOnly: true };
      }
      if (page.op === 'update') {
        if (!fs.existsSync(target.real) || fs.readFileSync(target.real, 'utf8') !== page.expectedCurrent) {
          throw Error('PSM_CONFLICT: Wiki 页面正文已变化；不覆盖，请重新预览');
        }
      } else {
        fs.mkdirSync(path.dirname(target.abs), { recursive: true });
      }
      const tmp = `${target.abs}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmp, String(page.content), { encoding: 'utf8', flag: 'wx' });
      try {
        if (page.createOnly === true) fs.linkSync(tmp, target.abs);
        else fs.renameSync(tmp, target.abs);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      if (fs.readFileSync(target.real, 'utf8') !== String(page.content)) refuse('Wiki 正文写入后回读未通过');
      try {
        commitIndex(wikiRootAbs, plan);
        return { ok: true, path: target.abs };
      } catch (error) {
        // 正文已经提交，重试时只能补索引。
        return { ok: false, indexError: error.message };
      }
    },
    async verifyWikiPage(page) {
      checkRoot();
      const { abs, real } = resolveInsideWikiRoot(wikiRootAbs, page.path);
      if (!sameTarget(real, abs)) refuse('Wiki 页面不能指向其他文件');
      const plan = prepareIndex(wikiRootAbs, page);
      let current = null;
      try { current = fs.readFileSync(real, 'utf8'); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const indexText = plan?.current ?? null;
      const index = !plan || plan.body === (indexText ?? '');
      return { ok: true, body: current === String(page.content), index, exists: current !== null, current, indexText };
    },
  };
}



  return { defaultWikiIo };
};

const wikisaveFactory = (deps, crypto, path) => {
  const { defaultWikiIo } = deps;
// 显式 Wiki 保存：预览必须绑定所选库、提案与现场；不参与任务收尾。
//
// 受控写入的最小能力（主题整理用）：
//   - create：新建页 + 固定索引追加（既有行为）。
//   - update：定点更新既有页正文（修旧引用、补正文），可同时定点修补索引。
//   - 索引定点修补 indexRemovals：按整行处理授权行（同义重复行去重时
//     保留一份、旧引用条目整行移除时保留 0 份）；只按整行判定，用途不同
//     的行一律保留。
// 不提供物理删除：去重与清理一律走「改写正文 + 索引定点修补」。
//
// 版本与确认保护：预览返回 revision（绑定提案、现场正文，动索引时另绑
// 现场索引全文），应用时必须与批准值一致；现场变了即 PSM_CONFLICT，
// 不覆盖。



const OPS = new Set(['create', 'update']);

/** 归一化固定索引追加项：只允许 index.md，snippet 非空。 */
function normalizeIndexUpdates(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw Error('Wiki 索引追加必须是数组');
  return raw.map((item) => {
    if (item?.path !== 'index.md' || typeof item.snippet !== 'string' || !item.snippet.trim()) {
      throw Error('Wiki 提案须列明固定索引 index.md 的非空追加内容');
    }
    return { path: item.path, snippet: item.snippet };
  });
}

/**
 * 归一化索引定点修补项：非空单行片段 + 保留份数。
 * 片段写成字符串时默认 keep=1（同义重复行去重：保留一份，删掉多余的整行）；
 * 写成 { snippet, keep } 时显式指定保留份数，keep=0 表示该整行全部移除
 * （旧引用条目替换用）。判定一律按整行，不按子串。
 */
function normalizeIndexRemovals(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw Error('Wiki 索引定点修补必须是数组');
  return raw.map((item) => {
    const snippet = typeof item === 'string' ? item : item?.snippet;
    if (typeof snippet !== 'string' || !snippet.trim()) throw Error('Wiki 索引定点修补片段必须是非空字符串');
    if (/[\r\n]/.test(snippet)) throw Error('Wiki 索引定点修补片段必须是单行');
    const keep = item?.keep === undefined ? 1 : item.keep;
    if (!Number.isInteger(keep) || keep < 0) throw Error('Wiki 索引定点修补的保留份数 keep 必须是非负整数');
    return { snippet, keep };
  });
}

function wikiProposal(raw) {
  const op = typeof raw?.op === 'string' && raw.op ? raw.op : 'create';
  if (!OPS.has(op)) throw Error('Wiki 操作只能是 create 或 update');
  const rel = typeof raw?.path === 'string' ? raw.path.replaceAll('\\', '/') : '';
  if (rel.startsWith('/') || /[:\0\r\n]/.test(rel) || rel.split('/').some((part) => !part || part === '.' || part === '..')
      || path.posix.extname(rel).toLowerCase() !== '.md' || rel.toLowerCase() === 'index.md') {
    throw Error('Wiki 页面必须是固定 Wiki 根内的 Markdown 相对路径，不能直接保存 index.md');
  }
  if (typeof raw.content !== 'string' || !raw.content.trim()) throw Error('Wiki 正文必须为非空字符串');
  if (Buffer.byteLength(raw.content, 'utf8') > 64 * 1024) throw Error('Wiki 正文超过 64 KiB 召回上限');
  if (typeof raw.evidence !== 'string' || !raw.evidence.trim()) throw Error('Wiki 提案必须附可核验的依据');
  const indexUpdates = normalizeIndexUpdates(raw.indexUpdates);
  const indexRemovals = normalizeIndexRemovals(raw.indexRemovals);
  if (op === 'create' && !indexUpdates.length) {
    throw Error('Wiki 提案须列明固定索引 index.md 的非空追加内容');
  }
  // 自相矛盾提案在预览就拒绝：同一索引行既要追加、又要整行移除（keep=0），
  // 执行结果取决于顺序，整次拒绝而不是猜一个顺序。
  const appended = new Set(indexUpdates.flatMap(({ snippet }) => snippet.split(/\r?\n/).map(line => line.trim())));
  for (const r of indexRemovals) {
    if (r.keep === 0 && appended.has(r.snippet.trim())) {
      throw Error('Wiki 提案自相矛盾：同一索引行既要追加又要整行移除');
    }
  }
  return { op, path: rel, content: raw.content, evidence: raw.evidence, indexUpdates, indexRemovals };
}

function createWikiSave(projectRoot, expectedRoot, raw) {
  const page = wikiProposal(raw);
  const request = { ...page, createOnly: page.op === 'create' };
  const io = defaultWikiIo(projectRoot, { expectedRoot });

  /**
   * revision 绑定提案与现场（含现场正文；动索引时另绑现场索引全文）：
   * 正文或索引一变即失配，批准不可套用到别的现场。
   * 没有索引动作时不绑索引：索引的无关变动不该卡住一次纯正文更新。
   */
  const touchesIndex = page.indexUpdates.length > 0 || page.indexRemovals.length > 0;
  const revisionOf = (scene) => crypto.createHash('sha256')
    .update(JSON.stringify([expectedRoot, page, scene.exists, scene.index, scene.current,
      touchesIndex ? scene.indexText : null]))
    .digest('hex');

  /** 现场判定：ready / already-done / conflict。 */
  const statusOf = (scene) => {
    if (page.op === 'update') {
      // 定点更新的目标必须已存在：不存在即冲突（新建请用 create）。
      if (!scene.exists) return 'conflict';
      if (scene.body && scene.index) return 'already-done';
      return 'ready';
    }
    if (scene.exists && !scene.body) return 'conflict';
    if (scene.body && scene.index) return 'already-done';
    return 'ready';
  };

  async function preview() {
    const scene = await io.verifyWikiPage(request);
    const status = statusOf(scene);
    if (status === 'conflict') return { status, path: page.path, current: scene.current };
    if (status === 'already-done') return { status, path: page.path };
    return { status: 'ready', page, revision: revisionOf(scene) };
  }

  async function apply(approvedRevision) {
    const scene = await io.verifyWikiPage(request);
    const status = statusOf(scene);
    if (status !== 'ready' || revisionOf(scene) !== approvedRevision) {
      throw Error('PSM_CONFLICT: Wiki 提案或现场与批准的预览不符；请重新预览');
    }
    // 正文已与批准内容一致时只补索引，绝不重写正文。
    const needsBody = !scene.body;
    // 现场索引一并绑定：预览到应用之间索引被改过 → 冲突，不按旧现场删行。
    // 没有索引动作时完全不绑、不碰索引。
    const expectedIndex = touchesIndex ? scene.indexText : undefined;
    let result;
    try {
      result = await io.applyWikiPage({ ...request, expectedCurrent: scene.current, expectedIndex, retryIndexOnly: !needsBody });
    } catch (error) {
      if (needsBody) throw error;
      return { status: 'partial-failure', path: page.path, message: error.message };
    }
    if (!result.ok) {
      try {
        result = await io.applyWikiPage({ ...request, expectedCurrent: scene.current, expectedIndex, retryIndexOnly: true });
      } catch (error) {
        return { status: 'partial-failure', path: page.path, message: error.message };
      }
    }
    const checked = await io.verifyWikiPage(request);
    if (!checked.body || !checked.index) return { status: 'partial-failure', path: page.path, message: result.indexError ?? 'Wiki 正文或索引回读未通过' };
    return { status: 'written', path: page.path };
  }
  return { preview, apply };
}

  return { createWikiSave };
};

const serverFactory = (deps) => {
/**
 * HTTP service factory for the compact memory viewer.
 *
 * The factory receives every dependency explicitly (the single-file builder
 * wires the same factory with inlined modules), captures no module-private
 * state and performs all writes through the shared store core + lock +
 * atomic replacement. It serves:
 *
 *   GET  /                    the compact page (no record data embedded)
 *   GET  /api/snapshot        full state snapshot + diagnostics + cache section
 *   PATCH /api/records/:id    restricted single-record update
 *   POST /api/cache/:id/apply     (retired, 410) staging writes removed in ticket 10
 *   POST /api/cache/:id/discard   (retired, 410) staging writes removed in ticket 10
 *   POST /api/cache/prune         (retired, 410) staging writes removed in ticket 10
 *
 * Security contract: loopback only, Host allowlist, bearer token for every
 * /api call (reads included), Origin check on writes, conservative whole-store
 * optimistic concurrency (store_revision), non-blocking lock acquisition
 * (503 when busy), strict JSON body limits.
 */
function createViewerServer(deps) {
  const { fs, path, crypto, http, store, lock, ledger, tags, cache } = deps;
  const { projectRoot, token, pageHtml } = deps;

  // 统一选址（工单 14）：调用方传入所选库目录时，记忆、账本、缓存、标签与
  // 锁都在同一库；缺省维持旧目录形态。
  const baseDir = deps.baseDir || null;
  const baseOpt = baseDir ? { baseDir } : {};
  const paths = lock.memoryPaths(projectRoot, baseOpt);
  const cacheFile = cache ? cache.cachePaths(projectRoot, baseOpt) : null;
  const MAX_BODY = 256 * 1024;
  const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
  const SCORE_KINDS = new Set([
    'human_positive', 'human_negative', 'applied_success', 'applied_failure',
    'still_valid', 'legacy_positive', 'legacy_negative',
  ]);

  const json = (res, status, payload) => {
    const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    });
    res.end(bytes);
  };

  const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

  /** store_revision: digest over raw bytes of memory.md + evidence.jsonl. */
  function storeRevision() {
    const memory = fs.existsSync(paths.memory) ? fs.readFileSync(paths.memory) : Buffer.alloc(0);
    const evidence = fs.existsSync(paths.ledger) ? fs.readFileSync(paths.ledger) : Buffer.alloc(0);
    return sha(Buffer.concat([memory, Buffer.from([0]), evidence]));
  }

  /** Full snapshot: records with current-version projections + diagnostics. */
  function buildSnapshot() {
    const diagnostics = [];
    // 标签只是只读旁路元数据：每次快照重载，不能影响存储版本或保存权限。
    const tagState = tags.loadTagTaxonomy(projectRoot, baseOpt);
    diagnostics.push(...tagState.diagnostics);
    let model = null;
    let ledgerEvents = [];
    if (!fs.existsSync(paths.memory)) {
      diagnostics.push({ kind: 'store', message: '缺少 memory.md；查看器只读，不会自动 init', impact: 'fatal' });
    } else {
      try {
        model = store.parseStore(fs.readFileSync(paths.memory, 'utf8'));
        diagnostics.push(...store.writeErrors(model));
      } catch (error) {
        diagnostics.push({ kind: 'store', message: error.message, impact: 'fatal' });
      }
    }
    try {
      ledgerEvents = ledger.readLedger(paths.root, { required: false, ...baseOpt }).events;
    } catch (error) {
      diagnostics.push({ kind: 'evidence', message: error.message, impact: 'fatal' });
    }
    const nowMs = Date.now();
    const records = [];
    if (model) {
      const invalid = new Set(diagnostics.filter((x) => x.kind === 'record').map((x) => x.id));
      for (const record of model.records) {
        if (invalid.has(record.id)) continue;
        const version = ledger.recordVersion(record);
        const projection = ledger.projectEvents(ledgerEvents, record.id, version);
        const scoreEvents = ledgerEvents.filter((event) => event.record_id === record.id
          && event.record_version === version && SCORE_KINDS.has(event.kind));
        records.push({
          id: record.id,
          type: record.type,
          status: record.status,
          group: record.group,
          tags: tagState.enabled ? tags.deriveTags(record, tagState.taxonomy) : [],
          content: record.content,
          created_at: record.created_at,
          record_version: version,
          positive: projection.positive,
          negative: projection.negative,
          last_scored_at: projection.last_scored_at,
          event_count: projection.event_count,
          score_event_count: scoreEvents.length,
          freshness: store.ruleFreshness(record, nowMs),
        });
      }
    }
    return {
      format: 'psm-viewer-snapshot-v2',
      // overrides 已反映到记录标签中，不随快照重复传输所有逐记录修正。
      taxonomy: { version: tagState.taxonomy.version, tags: tagState.taxonomy.tags },
      store_revision: storeRevision(),
      read_only: diagnostics.some((x) => x.impact === 'fatal'),
      diagnostics,
      groups: model ? model.groups : [],
      group_dimension: model?.store?.group_dimension || '',
      generated_at: new Date(nowMs).toISOString(),
      records,
      // cache 节是只读旁路：store_revision 口径不变（仍只哈希 memory.md 与
      // evidence.jsonl），cache 不参与其计算。
      cache: buildCacheSection(model, diagnostics),
    };
  }

  /**
   * 快照 cache 节恒空（工单10 合入阻断1，spec §6.5）：「用户点名才只读复核旧
   * 候选」是默认口径——查看器页面每次加载都会请求 snapshot，若快照读取旧候选
   * 就等于未经点名的复核。因此这里不读 cache.jsonl、不呈现任何候选；点名复核
   * 走显式 CLI `cache list` / `cache show`。cache 节保留恒空形状，页面契约不变。
   */
  function buildCacheSection(model, diagnostics) {
    void model; void diagnostics;
    return { count: 0, groups: [] };
  }

  function hostOk(req) {
    const host = String(req.headers.host || '');
    const name = host.replace(/:\d+$/, '');
    return ALLOWED_HOSTS.has(name) || ALLOWED_HOSTS.has(host);
  }

  function tokenOk(req) {
    const header = String(req.headers.authorization || '');
    return header === `Bearer ${token}`;
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) { reject(Object.assign(Error('请求体超限'), { code: 'TOO_LARGE' })); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  /** Restricted single-record update with optimistic whole-store concurrency. */
  async function patchRecord(req, res, id) {
    const payload = await readJsonPostBody(req, res, ['store_revision', 'content', 'type', 'status']);
    if (!payload) return;
    const guardErrors = store.editGuard({ content: payload.content, type: payload.type, status: payload.status });
    if (typeof payload.store_revision !== 'string' || guardErrors.length) {
      return json(res, 400, { error: 'VALIDATION', message: guardErrors.join('；') || '缺少 store_revision' });
    }
    // Non-blocking lock: a busy store answers 503 immediately instead of
    // stalling the event loop behind a synchronous wait.
    const lease = lock.tryAcquireStoreLocks(paths.root, baseOpt);
    if (!lease) return json(res, 503, { error: 'LOCK_BUSY', message: 'memory.lock 或 evidence.lock 正被其他进程持有；稍后重试' });
    try {
      const currentRevision = storeRevision();
      if (currentRevision !== payload.store_revision) {
        return json(res, 409, { error: 'CONFLICT', message: '库已被外部修改；草稿保留在页面，可重新加载后重试', store_revision: currentRevision });
      }
      let model;
      try { model = store.parseStore(fs.readFileSync(paths.memory, 'utf8')); } catch (error) {
        return json(res, 422, { error: 'READ_ONLY', message: `库损坏，只读: ${error.message}` });
      }
      const writeErrors = store.writeErrors(model);
      try { ledger.validateLedger(paths.root, baseOpt); } catch (error) { writeErrors.push({ kind: 'evidence', message: error.message, impact: 'fatal' }); }
      if (writeErrors.length) {
        return json(res, 422, { error: 'READ_ONLY', message: `库损坏，只读: ${writeErrors.map((x) => x.message).join('；')}` });
      }
      const record = model.records.find((x) => x.id === id);
      if (!record) return json(res, 404, { error: 'NOT_FOUND', message: `不存在记录: ${id}` });
      // Single-line contract applies only to content that actually changes;
      // resubmitting the record's own body stays a valid metadata-only edit.
      const nextContent = String(payload.content).trim();
      if (nextContent !== String(record.content || '').trim()) {
        const contractErrors = store.contentContractErrors(payload.content);
        if (contractErrors.length) {
          return json(res, 400, { error: 'CONTRACT', message: contractErrors.join('；') });
        }
      }
      record.content = payload.content.trim();
      record.type = payload.type;
      record.status = payload.status;
      // Sync compatibility projections exactly like the CLI does.
      const events = ledger.readLedger(paths.root, baseOpt).events;
      for (const item of model.records) {
        const projection = ledger.projectEvents(events, item.id, ledger.recordVersion(item));
        item.positive = projection.positive;
        item.negative = projection.negative;
        item.last_scored_at = projection.last_scored_at;
      }
      const bytes = Buffer.from(store.serialize(model), 'utf8');
      const onDisk = fs.readFileSync(paths.memory);
      if (onDisk.equals(bytes)) {
        return json(res, 200, { applied: false, unchanged: true, snapshot: buildSnapshot() });
      }
      // Full-model validation before anything touches disk.
      const reparsed = store.parseStore(bytes.toString('utf8'));
      const revalidate = store.writeErrors(reparsed);
      if (revalidate.length) {
        return json(res, 500, { error: 'SERIALIZE_GUARD', message: `序列化结果校验失败，未写入: ${revalidate.map((x) => x.message).join('；')}` });
      }
      try { lock.atomicReplace(paths.memory, bytes); } catch (error) {
        return json(res, 500, { error: 'WRITE_FAILED', message: `写入失败: ${error.message}` });
      }
      return json(res, 200, { applied: true, snapshot: buildSnapshot() });
    } catch (error) {
      return json(res, 500, { error: 'IO_FAILED', message: error.message });
    } finally {
      lease.release();
    }
  }

  /**
   * 写路由共用的安检链（patchRecord 与三条 cache 路由同构）：写方法先过 Origin
   * 同源（403 ORIGIN_REJECTED），再 Content-Type（415）、限长读体（413/400
   * BAD_BODY）、JSON 合法（400 BAD_JSON）、字段白名单（400 BAD_FIELDS，白名单
   * 按传入顺序拼接进错误文案）。返回解析后的 payload；已应答时返回 null。
   */
  async function readJsonPostBody(req, res, allowedFields) {
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originHost = '';
      try { originHost = new URL(origin).host; } catch { originHost = ''; }
      if (originHost !== String(req.headers.host || '')) {
        json(res, 403, { error: 'ORIGIN_REJECTED', message: '拒绝跨源写入' });
        return null;
      }
    }
    if (String(req.headers['content-type'] || '').split(';')[0].trim() !== 'application/json') {
      json(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE', message: '只接受 application/json' });
      return null;
    }
    let body;
    try { body = await readBody(req); } catch (error) {
      json(res, error.code === 'TOO_LARGE' ? 413 : 400, { error: 'BAD_BODY', message: error.message });
      return null;
    }
    let payload;
    try { payload = JSON.parse(body.toString('utf8')); } catch {
      json(res, 400, { error: 'BAD_JSON', message: '请求体不是合法 JSON' });
      return null;
    }
    const allowed = new Set(allowedFields);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some((key) => !allowed.has(key))) {
      json(res, 400, { error: 'BAD_FIELDS', message: `只允许 ${[...allowed].join('、')} 字段` });
      return null;
    }
    if (deps.rootUnchanged && !deps.rootUnchanged()) {
      json(res, 409, { error: 'CONFLICT', message: '所选库目录已变化；请重启查看器后重新确认' });
      return null;
    }
    return payload;
  }

  /**
   * CLI save 的无锁复刻：调用方已持有 memory.lock + evidence.lock。
   * mustWritable 式全量校验 → syncProjections → 基线比对（与 CLI save 同口径）
   * → serialize → 复查 → 原子替换。任何失败先于持久化抛出。
   */
  function saveModel(model) {
    const writeErrors = store.writeErrors(model);
    try { ledger.validateLedger(paths.root, baseOpt); } catch (error) { writeErrors.push({ kind: 'evidence', message: error.message, impact: 'fatal' }); }
    if (writeErrors.length) throw Error(`拒绝写入损坏库: ${writeErrors.map((x) => x.message).join('；')}`);
    const ledgerEvents = ledger.readLedger(paths.root, baseOpt).events;
    for (const item of model.records) {
      const projection = ledger.projectEvents(ledgerEvents, item.id, ledger.recordVersion(item));
      item.positive = projection.positive;
      item.negative = projection.negative;
      item.last_scored_at = projection.last_scored_at;
    }
    const file = paths.memory;
    const onDisk = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
    const fresh = onDisk.length ? store.parseStore(onDisk.toString('utf8')) : null;
    if (!fresh || !fresh.store) throw Error('拒绝写入损坏库: 加锁后重读失败');
    // 与 CLI save 相同的基线比对：next_id、分组形状、分组归属、重叠记录
    // 身份（type|status|content）与被移除记录。
    const before = new Map((fresh.records || []).map((r) => [r.id, `${r.type}|${r.status}|${r.content}`]));
    const edited = new Map(model.records.map((r) => [r.id, `${r.type}|${r.status}|${r.content}`]));
    const overlap = [...edited.keys()].filter((id) => before.has(id));
    const changedOverlap = overlap.filter((id) => before.get(id) !== edited.get(id));
    const removed = [...before.keys()].filter((id) => !edited.has(id));
    // 基线比对与 CLI save 同口径：`__baseline === null` 表示「持锁后刚读过、
    // 本进程就是当前写者」，等效 baselineKnown=true，跳过冲突比对；仅当基线
    // 摘要与磁盘不一致时才逐项比对并拒绝（±1 路径的二次预检）。
    const baselineKnown = model.__baseline === null || model.__baseline === sha(onDisk);
    if (!baselineKnown) {
      const diverged = [];
      if (String(fresh.store.next_id) !== String(model.store.next_id)) diverged.push('next_id');
      const groupShape = (m) => JSON.stringify(m.groups || []) + '|' + (m.store.group_dimension || '');
      if (groupShape(fresh) !== groupShape(model)) diverged.push('groups');
      const freshAssign = new Map((fresh.records || []).map((r) => [r.id, r.group || null]));
      const assignChanged = model.records.filter((r) => freshAssign.has(r.id) && freshAssign.get(r.id) !== (r.group || null)).map((r) => r.id);
      if (assignChanged.length) diverged.push(`分组归属 ${assignChanged.join(', ')}`);
      if (diverged.length || changedOverlap.length || removed.length) {
        throw Object.assign(Error(`PSM_CONFLICT: memory.md 已被外部修改（${changedOverlap.concat(removed, diverged).join(', ') || '?'}）；重读后重试`), { code: 'STORE_CONFLICT' });
      }
    }
    const bytes = Buffer.from(store.serialize(model), 'utf8');
    if (onDisk.equals(bytes)) return false;
    try { lock.atomicReplace(file, bytes); } catch (error) {
      throw Object.assign(Error(`写入失败: ${error.message}`), { code: 'WRITE_FAILED' });
    }
    return {};
  }

  /**
   * 暂存写路由退役报停（spec §0「保留能力」、§6.1、§6.3，工单10）：新版查看器
   * 不再提供暂存或批量落库。apply / discard / prune 三条路由一律 410——判定
   * 先于安检链深读与任何锁获取，不读体、不取锁、不触碰 cache.jsonl 与记忆库；
   * 旧候选只经快照 cache 节只读复核，确认走新版收尾流程。
   */
  function retiredCacheWriteRoute(res, action) {
    json(res, 410, {
      error: 'STAGING_RETIRED',
      message: `暂存写操作已退役（${action}）：新版查看器不再提供暂存落库、丢弃或清理。`
        + '旧候选保持原状，可在快照 cache 节只读复核；内容与使用反馈一律经任务收尾确认直写。',
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (!hostOk(req)) return json(res, 403, { error: 'HOST_REJECTED', message: '仅接受回环 Host' });
    if (url.pathname === '/' && req.method === 'GET') {
      const bytes = Buffer.from(pageHtml, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
      res.end(bytes);
      return;
    }
    if (url.pathname === '/api/snapshot' && req.method === 'GET') {
      if (!tokenOk(req)) return json(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的访问令牌；请使用本次启动输出的地址' });
      try { return json(res, 200, buildSnapshot()); } catch (error) { return json(res, 500, { error: 'IO_FAILED', message: error.message }); }
    }
    const patchMatch = url.pathname.match(/^\/api\/records\/(\d{4}|[1-9]\d{4,})$/);
    if (patchMatch && req.method === 'PATCH') {
      if (!tokenOk(req)) return json(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的访问令牌；请使用本次启动输出的地址' });
      return patchRecord(req, res, patchMatch[1]).catch((error) => json(res, 500, { error: 'IO_FAILED', message: error.message }));
    }
    // 三条 cache 写路由已退役（工单10）：令牌校验之后立即 410 报停，
    // 不再进入安检链深读、锁获取或任何落盘；未知 id/未知子命令同样退役报停。
    const cacheMatch = url.pathname.match(/^\/api\/cache\/([a-f0-9]{32})\/(apply|discard)$/);
    if (cacheMatch && req.method === 'POST') {
      if (!tokenOk(req)) return json(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的访问令牌；请使用本次启动输出的地址' });
      return retiredCacheWriteRoute(res, cacheMatch[2]);
    }
    if (url.pathname === '/api/cache/prune' && req.method === 'POST') {
      if (!tokenOk(req)) return json(res, 401, { error: 'UNAUTHORIZED', message: '缺少或错误的访问令牌；请使用本次启动输出的地址' });
      return retiredCacheWriteRoute(res, 'prune');
    }
    if (url.pathname.startsWith('/api/')) return json(res, 404, { error: 'NOT_FOUND', message: '未知接口' });
    // No arbitrary file service: everything outside the page and the API 404s.
    return json(res, 404, { error: 'NOT_FOUND', message: '不存在该资源' });
  });

  return { server, paths, storeRevision, buildSnapshot };
}

  return { createViewerServer };
};

const pageFactory = (deps) => {
/**
 * Compact viewer page for psm.
 *
 * The page is a single HTML string. Record data is never embedded; the page
 * reads the access token from the launch URL fragment, keeps it in memory and
 * calls the authenticated API. All record text is rendered via textContent.
 * Page JS deliberately avoids backticks and the sequence "</script>" so the
 * builder can inline it without escaping surprises.
 */

const VIEWER_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>项目记忆查看器</title>
<style>
:root {
  --border: #c9cfd6; --bg: #ffffff; --bg-alt: #f5f6f8; --text: #1a1d21;
  --muted: #5b636d; --accent: #0b5cad; --danger: #b3261e; --ok: #146c2e;
  --type-experience: #e8f0fe; --type-pitfall: #fce8e6; --type-decision: #e6f4ea;
  --type-constraint: #fef7e0; --type-fact: #f3e8fd;
  --status-active: #e6f4ea; --status-review: #fef7e0; --status-disabled: #eceef1;
  --net-pos: #e6f4ea; --net-neg: #fce8e6; --net-zero: #f5f6f8;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text);
  font: 13px/1.45 -apple-system, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif; }
body { display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
button, input, select, textarea { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
#toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center;
  padding: 6px 12px; border-bottom: 1px solid var(--border); min-height: 38px;
  position: sticky; top: 0; background: var(--bg); z-index: 3; }
#toolbar label { color: var(--muted); white-space: nowrap; }
#toolbar input[type=search] { width: 180px; padding: 3px 6px; border: 1px solid var(--border); border-radius: 3px; }
#toolbar select { padding: 3px 4px; border: 1px solid var(--border); border-radius: 3px; background: var(--bg); }
#toolbar button { padding: 3px 10px; border: 1px solid var(--border); border-radius: 3px; background: var(--bg-alt); cursor: pointer; }
#toolbar button:hover { border-color: var(--accent); }
#tag-filter { position: relative; max-width: 100%; }
#tag-filter summary { padding: 3px 10px; border: 1px solid var(--border); border-radius: 3px;
  background: var(--bg-alt); cursor: pointer; }
#tag-options { position: absolute; top: 100%; left: 0; z-index: 4; padding: 6px;
  width: 260px; max-width: calc(100vw - 24px); max-height: 240px; overflow-y: auto;
  background: var(--bg); border: 1px solid var(--border); box-shadow: 0 3px 10px #0002; }
#toolbar #tag-options label { display: flex; gap: 6px; align-items: center;
  white-space: normal; overflow-wrap: anywhere; padding: 3px 0; }
.tag-chip { display: inline-block; max-width: 100%; padding: 0 5px; margin-right: 4px;
  background: var(--bg-alt); border: 1px solid var(--border); border-radius: 3px;
  font-size: 11px; line-height: 18px; vertical-align: middle; overflow: hidden; text-overflow: ellipsis; }
#editor-tags { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
#editor-tags .tag-chip { white-space: normal; overflow-wrap: anywhere; }
.pill.op-add, .pill.op-update { background: var(--type-decision); }
.pill.op-delete { background: var(--type-pitfall); color: var(--danger); }
.pill.op-plus { background: var(--net-pos); color: var(--ok); }
.pill.op-minus { background: var(--net-neg); color: var(--danger); }
.pill.op-stale { background: var(--type-pitfall); color: var(--danger); }
.pill.op-conflict { background: var(--status-review); }
.pill.op-new { background: var(--type-experience); }
#main { display: flex; gap: 0; flex: 1; min-height: 0; }
#list { flex: 1; min-width: 0; overflow-y: auto; overflow-x: hidden; position: relative; }
#editor { width: 390px; flex: none; border-left: 1px solid var(--border);
  display: flex; flex-direction: column; background: var(--bg); }
#editor.hidden { display: none; }
.group-head { display: flex; align-items: center; gap: 6px; padding: 4px 12px;
  background: var(--bg-alt); border-bottom: 1px solid var(--border); cursor: pointer;
  font-weight: 600; height: 29px; user-select: none; }
.group-head .count { color: var(--muted); font-weight: 400; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
/* 固定列宽（table-layout: fixed 下同作用于 th/td），保证表头与内容纵向对齐 */
col.c-id { width: 56px; }
col.c-type { width: 70px; }
col.c-status { width: 70px; }
col.c-net { width: 72px; }
col.c-pos, col.c-neg { width: 44px; }
col.c-fresh { width: 64px; }
col.c-time { width: 150px; }
thead th { position: sticky; top: 0; background: var(--bg); border-bottom: 1px solid var(--border);
  text-align: left; padding: 4px 6px; font-weight: 600; white-space: nowrap; z-index: 2; }
thead th.num { text-align: right; }
tbody td { border-bottom: 1px solid var(--border); padding: 0 6px; height: 31px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; vertical-align: middle; }
tbody tr { cursor: pointer; }
tbody tr:hover td { background: var(--bg-alt); }
tbody tr.selected td { background: #e8f0fe; }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
td .pill { display: inline-block; padding: 0 6px; border-radius: 3px; line-height: 20px;
  border: 1px solid rgba(0, 0, 0, 0.14); }
.c-type-experience { background: var(--type-experience); }
.c-type-pitfall { background: var(--type-pitfall); }
.c-type-decision { background: var(--type-decision); }
.c-type-constraint { background: var(--type-constraint); }
.c-type-fact { background: var(--type-fact); }
.c-status-active { background: var(--status-active); }
.c-status-review { background: var(--status-review); }
.c-status-disabled { background: var(--status-disabled); color: var(--muted); }
.c-net-pos { background: var(--net-pos); color: var(--ok); }
.c-net-neg { background: var(--net-neg); color: var(--danger); }
.c-net-zero { background: var(--net-zero); }
.unrated { color: var(--muted); font-style: normal; }
#editor-head { padding: 6px 10px; border-bottom: 1px solid var(--border); font-weight: 600; }
#editor-body { flex: 1; overflow-y: auto; padding: 8px 10px; display: flex; flex-direction: column; gap: 8px; }
#editor-body textarea { width: 100%; min-height: 220px; resize: vertical; padding: 6px;
  border: 1px solid var(--border); border-radius: 3px; font-family: inherit; }
#editor-body .row { display: flex; gap: 6px; align-items: center; }
#editor-body .row label { width: 64px; color: var(--muted); flex: none; }
#editor-body select { flex: 1; padding: 3px 4px; border: 1px solid var(--border); border-radius: 3px; }
#editor-meta { font-size: 12px; color: var(--muted); display: grid;
  grid-template-columns: auto 1fr; gap: 2px 8px; word-break: break-all; }
#editor-foot { border-top: 1px solid var(--border); padding: 6px 10px; display: flex;
  gap: 6px; align-items: center; position: sticky; bottom: 0; background: var(--bg); }
#editor-foot button { padding: 4px 12px; border: 1px solid var(--border); border-radius: 3px; cursor: pointer; }
#save-btn { background: var(--accent); border-color: var(--accent); color: #fff; }
#save-btn:disabled { background: var(--muted); border-color: var(--muted); cursor: default; }
#status-line { padding: 3px 12px; border-top: 1px solid var(--border); color: var(--muted); min-height: 24px; flex: none; }
#status-line.error { color: var(--danger); }
#status-line.conflict { color: var(--danger); font-weight: 600; }
#banner { display: none; padding: 8px 12px; background: #fef7e0; border-bottom: 1px solid var(--border); }
#banner.show { display: block; }
#empty { padding: 24px 12px; color: var(--muted); }
#mobile-toggle { display: none; }
@media (max-width: 767px) {
  #editor { position: fixed; inset: 0; width: auto; z-index: 5; }
  #mobile-toggle { display: inline-block; }
  .hide-narrow { display: none; }
  .group-head { height: auto; min-height: 29px; overflow-wrap: anywhere; }
  #toolbar input[type=search] { width: 130px; max-width: 100%; }
  #tag-filter { position: static; }
  #tag-options { left: 12px; }
  #tag-filter summary { min-height: 32px; }
  col.c-id { width: 44px; }
  col.c-type, col.c-status { width: 48px; }
  col.c-time { width: 90px; }
  tbody td, thead th { padding: 0 4px; }
  button, select, input { min-height: 32px; }
}
</style>
</head>
<body>
<div id="banner" role="alert"></div>
<div id="toolbar" role="toolbar" aria-label="筛选与视图控制">
  <label for="q">搜索</label><input id="q" type="search" placeholder="正文或 ID">
  <label for="f-type">类型</label><select id="f-type"><option value="">全部</option></select>
  <label for="f-status">状态</label><select id="f-status"><option value="">全部</option></select>
  <label for="f-group" class="hide-narrow">存储分组</label><select id="f-group" class="hide-narrow"><option value="">全部</option></select>
  <details id="tag-filter"><summary id="tag-summary">标签 · 全部</summary>
    <div id="tag-options" role="group" aria-label="标签多选，任一匹配"></div></details>
  <label for="f-evidence">评分</label><select id="f-evidence">
    <option value="">全部</option><option value="has">有证据</option>
    <option value="rated">已评分</option><option value="unrated">未评分</option></select>
  <label for="view-group">分组</label><select id="view-group">
    <option value="type">按类型</option><option value="">不分组</option>
    <option value="status">按状态</option><option value="tag">按标签</option><option value="group">按存储分组</option>
    <option value="month">按创建月份</option></select>
  <label for="sort-key">排序</label><select id="sort-key">
    <option value="created_at">创建时间</option><option value="id">ID</option>
    <option value="positive">正分</option><option value="negative">负分</option>
    <option value="net">净分</option><option value="freshness">新鲜度</option>
    <option value="length">正文长度</option></select>
  <button id="sort-dir" aria-label="切换升降序">降序 ↓</button>
  <label for="color-mode">上色</label><select id="color-mode">
    <option value="type">按类型</option><option value="status">按状态</option>
    <option value="net">按净分</option><option value="">不上色</option></select>
  <button id="reload">重新加载</button>
  <button id="mobile-toggle">列表 / 编辑</button>
</div>
<div id="main">
  <div id="list" role="region" aria-label="记忆列表"></div>
  <section id="editor" class="hidden" aria-label="编辑区">
    <div id="editor-head">编辑</div>
    <div id="editor-body">
      <div id="editor-meta"></div>
      <div id="editor-tags" aria-label="派生标签（只读）"></div>
      <div class="row"><label for="e-type">类型</label><select id="e-type"></select></div>
      <div class="row"><label for="e-status">状态</label><select id="e-status"></select></div>
      <label for="e-content">正文</label>
      <textarea id="e-content" spellcheck="false"></textarea>
    </div>
    <div id="editor-foot">
      <button id="save-btn">保存 (Ctrl+S)</button>
      <button id="reset-btn">重置草稿</button>
      <span id="dirty-flag" aria-live="polite"></span>
    </div>
  </section>
</div>
<div id="status-line" role="status"></div>
<script>
(function () {
'use strict';
var TYPE_LABEL = { experience: '经验', pitfall: '避坑', decision: '决策', constraint: '约束', fact: '事实' };
var STATUS_LABEL = { active: '启用', review: '待复核', disabled: '停用' };
var TYPES = ['experience', 'pitfall', 'decision', 'constraint', 'fact'];
var STATUSES = ['active', 'review', 'disabled'];

// Token hand-off: the fragment never reaches the server or history. A
// fragment-only change does not reload the page, so the token is kept in
// sessionStorage (tab-scoped, cleared with the tab) and the fragment is
// removed immediately. A full reload without the stored token means the
// launch URL must be re-opened; the page never falls back to unauthenticated
// access.
var token = '';
try {
  if (location.hash.indexOf('#token=') === 0) {
    token = location.hash.slice(7);
    sessionStorage.setItem('psm-viewer-token', token);
  } else {
    token = sessionStorage.getItem('psm-viewer-token') || '';
  }
} catch (e) { /* storage may be unavailable; memory token still works */ }
if (location.hash.indexOf('#token=') === 0) {
  try { history.replaceState(null, '', location.pathname); } catch (e) { /* best effort */ }
}

var state = {
  snapshot: null, records: [], groups: [], readOnly: false,
  q: '', fType: '', fStatus: '', fGroup: '', fEvidence: '', fTags: [],
  viewGroup: 'type', sortKey: 'created_at', sortDesc: true, colorMode: 'type',
  collapsed: {}, selectedId: null,
  edit: { status: 'clean', draft: null, baseline: null, message: '' },
};

var $ = function (id) { return document.getElementById(id); };
var els = {
  q: $('q'), fType: $('f-type'), fStatus: $('f-status'), fGroup: $('f-group'),
  fEvidence: $('f-evidence'), viewGroup: $('view-group'), sortKey: $('sort-key'),
  sortDir: $('sort-dir'), colorMode: $('color-mode'), reload: $('reload'),
  list: $('list'), editor: $('editor'), editorMeta: $('editor-meta'), editorTags: $('editor-tags'),
  tagOptions: $('tag-options'), tagSummary: $('tag-summary'),
  eType: $('e-type'), eStatus: $('e-status'), eContent: $('e-content'),
  saveBtn: $('save-btn'), resetBtn: $('reset-btn'), dirtyFlag: $('dirty-flag'),
  statusLine: $('status-line'), banner: $('banner'), mobileToggle: $('mobile-toggle'),
};

function fillSelect(el, values, labels) {
  for (var i = 0; i < values.length; i++) {
    var o = document.createElement('option');
    o.value = values[i]; o.textContent = labels[values[i]] || values[i];
    el.appendChild(o);
  }
}
fillSelect(els.fType, TYPES, TYPE_LABEL);
fillSelect(els.fStatus, STATUSES, STATUS_LABEL);
fillSelect(els.eType, TYPES, TYPE_LABEL);
fillSelect(els.eStatus, STATUSES, STATUS_LABEL);

function setStatus(text, kind) {
  els.statusLine.textContent = text || '';
  els.statusLine.className = kind || '';
}
function showBanner(text) {
  els.banner.textContent = text || '';
  els.banner.className = text ? 'show' : '';
}

function api(pathname, options) {
  options = options || {};
  options.headers = Object.assign({ Authorization: 'Bearer ' + token }, options.headers || {});
  return fetch(pathname, options).then(function (res) {
    return res.json().then(function (body) {
      return { status: res.status, body: body };
    });
  });
}

function acceptSnapshot(snapshot) {
  state.snapshot = snapshot;
  state.records = snapshot.records || [];
  state.groups = snapshot.groups || [];
  state.readOnly = !!snapshot.read_only;
  var msgs = (snapshot.diagnostics || []).map(function (d) { return d.message; });
  showBanner(state.readOnly ? '库损坏或格式不支持，只读诊断模式：' + msgs.join('；') : msgs.join('；'));
  rebuildGroupFilter();
  rebuildTagFilter();
}

function load() {
  if (!token) {
    showBanner('页面令牌已丢失（刷新或手动输入地址所致）。请从本次启动输出的地址重新打开。');
    setStatus('未认证', 'error');
    return;
  }
  setStatus('加载中…');
  api('/api/snapshot').then(function (r) {
    if (r.status === 401) {
      showBanner('访问令牌错误。请使用本次启动输出的完整地址。');
      setStatus('未认证', 'error');
      return;
    }
    if (r.status !== 200) { setStatus('加载失败: ' + (r.body.message || r.status), 'error'); return; }
    acceptSnapshot(r.body);
    render();
    var msg = '共 ' + state.records.length + ' 条 · 修订 ' + r.body.store_revision.slice(0, 8);
    if (state.readOnly) msg += ' · 只读';
    setStatus(msg);
    if (state.selectedId && !findRecord(state.selectedId)) closeEditor();
    if (state.selectedId) refreshEditorBaseline();
  }).catch(function (e) { setStatus('加载失败: ' + e.message, 'error'); });
}

function rebuildGroupFilter() {
  var current = els.fGroup.value;
  while (els.fGroup.options.length > 1) els.fGroup.remove(1);
  for (var i = 0; i < state.groups.length; i++) {
    var o = document.createElement('option');
    o.value = state.groups[i].id;
    o.textContent = state.groups[i].title + ' (' + state.groups[i].id + ')';
    els.fGroup.appendChild(o);
  }
  els.fGroup.value = current;
}

// v1 快照没有 tags，统一按无标签处理，不改变原有分组与编辑行为。
function recordTags(r) { return Array.isArray(r.tags) ? r.tags : []; }

function updateTagSummary() {
  els.tagSummary.textContent = state.fTags.length ? '标签 · 已选 ' + state.fTags.length + '（任一）' : '标签 · 全部';
}
function rebuildTagFilter() {
  var names = [];
  var add = function (tag) { if (names.indexOf(tag) < 0) names.push(tag); };
  ((state.snapshot.taxonomy || {}).tags || []).forEach(function (rule) { add(rule.name); });
  state.records.forEach(function (r) { recordTags(r).forEach(add); });
  state.fTags = state.fTags.filter(function (tag) { return names.indexOf(tag) >= 0; });
  els.tagOptions.textContent = '';
  var clear = document.createElement('button'); clear.type = 'button'; clear.textContent = '清除筛选';
  clear.addEventListener('click', function () { state.fTags = []; rebuildTagFilter(); render(); });
  els.tagOptions.appendChild(clear);
  if (!names.length) {
    var empty = document.createElement('div'); empty.textContent = '暂无标签'; els.tagOptions.appendChild(empty);
  }
  names.forEach(function (tag) {
    var label = document.createElement('label');
    var input = document.createElement('input'); input.type = 'checkbox'; input.value = tag;
    input.checked = state.fTags.indexOf(tag) >= 0;
    input.addEventListener('change', function () {
      state.fTags = state.fTags.filter(function (value) { return value !== tag; });
      if (input.checked) state.fTags.push(tag);
      updateTagSummary(); render();
    });
    var text = document.createElement('span'); text.textContent = tag;
    label.appendChild(input); label.appendChild(text); els.tagOptions.appendChild(label);
  });
  updateTagSummary();
}

function findRecord(id) {
  for (var i = 0; i < state.records.length; i++) if (state.records[i].id === id) return state.records[i];
  return null;
}

function codePoints(s) { var n = 0; for (var c of s) n++; return n; }

function netScore(r) { return r.positive - r.negative; }

function monthKey(iso) { return String(iso || '').slice(0, 7) || '未知'; }

function filtered() {
  var q = state.q.trim().toLowerCase();
  return state.records.filter(function (r) {
    if (state.fType && r.type !== state.fType) return false;
    if (state.fStatus && r.status !== state.fStatus) return false;
    if (state.fGroup && r.group !== state.fGroup) return false;
    if (state.fTags.length && !recordTags(r).some(function (tag) { return state.fTags.indexOf(tag) >= 0; })) return false;
    if (state.fEvidence === 'has' && !(r.event_count > 0)) return false;
    if (state.fEvidence === 'rated' && !(r.score_event_count > 0)) return false;
    if (state.fEvidence === 'unrated' && !(r.score_event_count === 0)) return false;
    if (q && r.id.indexOf(q) < 0 && r.content.toLowerCase().indexOf(q) < 0) return false;
    return true;
  });
}

function compareIds(a, b) {
  // Numeric comparison safe beyond the 2^53 limit: compare by length then lexically.
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : (a > b ? 1 : 0);
}

function sortRecords(list) {
  var key = state.sortKey, dir = state.sortDesc ? -1 : 1;
  var val = function (r) {
    if (key === 'net') return netScore(r);
    if (key === 'length') return codePoints(r.content);
    if (key === 'created_at') return r.created_at || '';
    return r[key];
  };
  return list.slice().sort(function (a, b) {
    var va = val(a), vb = val(b), c = 0;
    if (typeof va === 'number' && typeof vb === 'number') c = va - vb;
    else c = va < vb ? -1 : (va > vb ? 1 : 0);
    if (c === 0) c = compareIds(a.id, b.id); // stable secondary order
    return c * dir;
  });
}

function groupKey(r) {
  if (state.viewGroup === 'type') return 'type:' + r.type;
  if (state.viewGroup === 'status') return 'status:' + r.status;
  if (state.viewGroup === 'group') return 'group:' + (r.group || '');
  if (state.viewGroup === 'tag') return 'tag:' + (recordTags(r)[0] || '');
  if (state.viewGroup === 'month') return 'month:' + monthKey(r.created_at);
  return '';
}
function groupTitle(key) {
  if (!key) return '';
  var p = key.split(':'), kind = p[0], v = p.slice(1).join(':');
  if (kind === 'type') return TYPE_LABEL[v] || v;
  if (kind === 'status') return STATUS_LABEL[v] || v;
  if (kind === 'group') {
    if (!v) return '未分组';
    for (var i = 0; i < state.groups.length; i++) if (state.groups[i].id === v) return state.groups[i].title;
    return v;
  }
  if (kind === 'tag') return v || '未标记';
  if (kind === 'month') return v + ' (UTC)';
  return key;
}
function groupOrder(key) {
  var order = { type: TYPES, status: STATUSES };
  var kind = key.split(':')[0], v = key.slice(kind.length + 1);
  if (order[kind]) { var i = order[kind].indexOf(v); return (i < 0 ? 99 : i) + ''; }
  if (kind === 'month') return v;
  return v;
}

function pill(cls, text) {
  var s = document.createElement('span');
  s.className = 'pill ' + cls; s.textContent = text;
  return s;
}

function tagChip(tag) {
  var chip = document.createElement('span');
  chip.className = 'tag-chip'; chip.textContent = tag; chip.title = tag;
  return chip;
}

function netCell(r) {
  var td = document.createElement('td'); td.className = 'num';
  if (r.score_event_count === 0) {
    var s = document.createElement('span'); s.className = 'unrated'; s.textContent = '未评分';
    td.appendChild(s);
    if (r.event_count > 0) {
      // 仅有谱系等非评分事件时同时显示「有证据」，与评分事件数明确区分（规格）
      var ev = document.createElement('span'); ev.className = 'unrated';
      ev.textContent = ' · 有证据'; ev.title = '当前版本有 ' + r.event_count + ' 条非评分事件';
      td.appendChild(ev);
    }
  } else {
    var net = netScore(r);
    var cls = net > 0 ? 'c-net-pos' : (net < 0 ? 'c-net-neg' : 'c-net-zero');
    td.appendChild(pill(cls, (net > 0 ? '+' : '') + net));
  }
  return td;
}

function render() {
  els.list.textContent = '';
  var list = sortRecords(filtered());
  if (!list.length) {
    var d = document.createElement('div'); d.id = 'empty';
    d.textContent = state.records.length ? '无符合筛选条件的记录' : '库中没有记录';
    els.list.appendChild(d); return;
  }
  var groups = {};
  var order = [];
  for (var i = 0; i < list.length; i++) {
    var k = groupKey(list[i]);
    if (!groups[k]) { groups[k] = []; order.push(k); }
    groups[k].push(list[i]);
  }
  if (state.viewGroup) {
    order.sort(function (a, b) {
      var ga = groupOrder(a), gb = groupOrder(b);
      if (state.viewGroup === 'month') return ga < gb ? 1 : (ga > gb ? -1 : 0);
      return ga < gb ? -1 : (ga > gb ? 1 : 0);
    });
  }
  for (var gi = 0; gi < order.length; gi++) {
    var key = order[gi], recs = groups[key];
    if (state.viewGroup) {
      var head = document.createElement('div');
      head.className = 'group-head'; head.setAttribute('role', 'button');
      head.tabIndex = 0;
      var isCollapsed = !!state.collapsed[key];
      head.textContent = (isCollapsed ? '▸ ' : '▾ ') + groupTitle(key) + ' ';
      var cnt = document.createElement('span'); cnt.className = 'count';
      cnt.textContent = recs.length + ' 条';
      head.appendChild(cnt);
      head.addEventListener('click', toggleGroup(key));
      head.addEventListener('keydown', groupKeydown(key));
      els.list.appendChild(head);
      if (isCollapsed) continue;
    }
    els.list.appendChild(buildTable(recs));
  }
}
function toggleGroup(key) {
  return function () { state.collapsed[key] = !state.collapsed[key]; render(); };
}
function groupKeydown(key) {
  return function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); state.collapsed[key] = !state.collapsed[key]; render(); }
  };
}

function buildTable(recs) {
  var table = document.createElement('table');
  var cg = document.createElement('colgroup');
  ['c-id', 'c-type', 'c-status', 'c-net hide-narrow', 'c-pos hide-narrow',
   'c-neg hide-narrow', 'c-fresh hide-narrow', 'c-time', 'c-body'].forEach(function (cls) {
    var col = document.createElement('col');
    cls.split(' ').forEach(function (c) { col.classList.add(c); });
    cg.appendChild(col);
  });
  table.appendChild(cg);
  var thead = document.createElement('thead');
  var hr = document.createElement('tr');
  ['ID', '类型', '状态', '净分', '正', '负', '新鲜度', '创建时间', '正文'].forEach(function (h, i) {
    var th = document.createElement('th'); th.textContent = h;
    if (i >= 3 && i <= 6) th.className = 'num hide-narrow';
    hr.appendChild(th);
  });
  thead.appendChild(hr); table.appendChild(thead);
  var tb = document.createElement('tbody');
  for (var i = 0; i < recs.length; i++) tb.appendChild(buildRow(recs[i]));
  table.appendChild(tb);
  return table;
}

function buildRow(r) {
  var tr = document.createElement('tr');
  if (r.id === state.selectedId) tr.className = 'selected';
  tr.addEventListener('click', function () { selectRecord(r.id); });
  var cells = [];
  var idTd = document.createElement('td'); idTd.textContent = r.id; cells.push(idTd);
  var typeTd = document.createElement('td');
  var statusTd = document.createElement('td');
  if (state.colorMode === 'type') {
    typeTd.appendChild(pill('c-type-' + r.type, TYPE_LABEL[r.type] || r.type));
    statusTd.textContent = STATUS_LABEL[r.status] || r.status;
  } else if (state.colorMode === 'status') {
    typeTd.textContent = TYPE_LABEL[r.type] || r.type;
    statusTd.appendChild(pill('c-status-' + r.status, STATUS_LABEL[r.status] || r.status));
  } else {
    typeTd.textContent = TYPE_LABEL[r.type] || r.type;
    statusTd.textContent = STATUS_LABEL[r.status] || r.status;
  }
  cells.push(typeTd); cells.push(statusTd);
  var net = netCell(r); net.classList.add('hide-narrow'); cells.push(net);
  var pos = document.createElement('td'); pos.className = 'num hide-narrow';
  pos.textContent = r.score_event_count === 0 ? '—' : String(r.positive); cells.push(pos);
  var neg = document.createElement('td'); neg.className = 'num hide-narrow';
  neg.textContent = r.score_event_count === 0 ? '—' : String(r.negative); cells.push(neg);
  var fresh = document.createElement('td'); fresh.className = 'num hide-narrow';
  fresh.textContent = r.freshness.toFixed(2);
  fresh.title = '规则估算的新鲜度（按类型半衰期），不代表内容已验证'; cells.push(fresh);
  var time = document.createElement('td'); time.textContent = (r.created_at || '').replace('T', ' ').replace('Z', ''); cells.push(time);
  var body = document.createElement('td');
  // 标签分组已在标题显示首标签，行内保留其余标签；其他视图显示全部。
  var tags = recordTags(r); body.title = tags.join(' · ') + (tags.length ? '\\n' : '') + r.content;
  (state.viewGroup === 'tag' ? tags.slice(1) : tags).forEach(function (tag) { body.appendChild(tagChip(tag)); });
  var preview = document.createElement('span'); preview.textContent = r.content.replace(/\\s+/g, ' ');
  body.appendChild(preview);
  cells.push(body);
  if (state.colorMode === 'net') {
    var n = netScore(r);
    if (r.score_event_count > 0) tr.style.background = n > 0 ? 'var(--net-pos)' : (n < 0 ? 'var(--net-neg)' : 'var(--net-zero)');
  }
  for (var i = 0; i < cells.length; i++) tr.appendChild(cells[i]);
  return tr;
}

function selectRecord(id) {
  if (state.edit.status === 'dirty' && state.selectedId && state.selectedId !== id) {
    if (!confirm('当前记录有未保存修改，切换将丢弃草稿。继续？')) return;
  }
  state.selectedId = id;
  openEditor();
  render();
}

function openEditor() {
  var r = findRecord(state.selectedId);
  if (!r) { closeEditor(); return; }
  els.editor.classList.remove('hidden');
  state.edit.status = 'clean';
  state.edit.draft = { content: r.content, type: r.type, status: r.status };
  state.edit.baseline = { content: r.content, type: r.type, status: r.status };
  renderEditor(r);
}
function closeEditor() {
  state.selectedId = null;
  state.edit = { status: 'clean', draft: null, baseline: null, message: '' };
  els.editor.classList.add('hidden');
}
function refreshEditorBaseline() {
  var r = findRecord(state.selectedId);
  if (!r || !state.edit.draft) return;
  if (state.edit.status === 'clean') {
    state.edit.draft = { content: r.content, type: r.type, status: r.status };
    state.edit.baseline = { content: r.content, type: r.type, status: r.status };
    renderEditor(r);
  }
  // dirty/conflict: never overwrite the user's draft silently.
}

function renderEditor(r) {
  var meta = els.editorMeta; meta.textContent = '';
  var pairs = [
    ['ID', r.id],
    ['创建时间', r.created_at],
    ['版本', r.record_version.slice(0, 12) + '…'],
    ['评分', r.score_event_count === 0 ? '未评分' : ('+' + r.positive + ' / -' + r.negative + '（净 ' + netScore(r) + '）')],
    ['证据事件', String(r.event_count)],
    ['最后评分', r.last_scored_at || '—'],
  ];
  for (var i = 0; i < pairs.length; i++) {
    var dt = document.createElement('div'); dt.textContent = pairs[i][0];
    var dd = document.createElement('div'); dd.textContent = pairs[i][1];
    meta.appendChild(dt); meta.appendChild(dd);
  }
  els.editorTags.textContent = '';
  var tags = recordTags(r);
  if (!tags.length) els.editorTags.textContent = '标签：未标记';
  tags.forEach(function (tag) { els.editorTags.appendChild(tagChip(tag)); });
  els.eContent.value = state.edit.draft.content;
  els.eType.value = state.edit.draft.type;
  els.eStatus.value = state.edit.draft.status;
  els.eContent.disabled = state.readOnly || state.edit.status === 'saving';
  els.eType.disabled = els.eContent.disabled;
  els.eStatus.disabled = els.eContent.disabled;
  updateDirtyFlag();
}

function updateDirtyFlag() {
  var d = state.edit.draft, b = state.edit.baseline;
  var dirty = d && b && (d.content !== b.content || d.type !== b.type || d.status !== b.status);
  if (dirty && state.edit.status === 'clean') state.edit.status = 'dirty';
  if (!dirty && state.edit.status === 'dirty') state.edit.status = 'clean';
  els.dirtyFlag.textContent = state.edit.status === 'dirty' ? '未保存' :
    state.edit.status === 'saving' ? '保存中…' :
    state.edit.status === 'saved' ? '已保存' :
    state.edit.status === 'conflict' ? '冲突' : '';
  els.saveBtn.disabled = state.readOnly || state.edit.status === 'saving' || state.edit.status === 'clean';
}

function markDraft() {
  if (!state.edit.draft) return;
  state.edit.draft.content = els.eContent.value;
  state.edit.draft.type = els.eType.value;
  state.edit.draft.status = els.eStatus.value;
  updateDirtyFlag();
}

function save() {
  if (!state.selectedId || !state.edit.draft) return;
  if (state.edit.status === 'saving') return;
  if (state.readOnly) { setStatus('库为只读，无法保存', 'error'); return; }
  var draft = Object.assign({}, state.edit.draft);
  var recordId = state.selectedId;
  state.edit.status = 'saving';
  updateDirtyFlag();
  setStatus('保存中…');
  api('/api/records/' + recordId, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      store_revision: state.snapshot.store_revision,
      content: draft.content, type: draft.type, status: draft.status,
    }),
  }).then(function (r) {
    if (r.status === 200) {
      acceptSnapshot(r.body.snapshot);
      if (r.body.applied) {
        state.edit.status = 'saved';
        state.edit.baseline = draft;
        setStatus('已保存');
      } else {
        state.edit.status = 'clean';
        state.edit.baseline = draft;
        setStatus('无实际变化，未写入');
      }
      render(); renderEditor(findRecord(recordId));
      return;
    }
    if (r.status === 409) {
      state.edit.status = 'conflict';
      setStatus('冲突：' + (r.body.message || '库已被外部修改') + '。草稿已保留；点击「重新加载」获取最新内容，草稿可用 Ctrl+C 从编辑框复制。', 'conflict');
      updateDirtyFlag();
      return;
    }
    if (r.status === 503) {
      state.edit.status = 'dirty';
      setStatus('存储正被其他进程写入（锁忙），请稍后重试。草稿已保留。', 'error');
      updateDirtyFlag();
      return;
    }
    state.edit.status = 'error';
    setStatus('保存失败：' + (r.body.message || ('HTTP ' + r.status)) + '。草稿已保留。', 'error');
    updateDirtyFlag();
  }).catch(function (e) {
    state.edit.status = 'error';
    setStatus('保存失败：' + e.message + '。草稿已保留。', 'error');
    updateDirtyFlag();
  });
}

// ---------------------------------------------------------------------------
els.q.addEventListener('input', function () { state.q = els.q.value; render(); });
els.fType.addEventListener('change', function () { state.fType = els.fType.value; render(); });
els.fStatus.addEventListener('change', function () { state.fStatus = els.fStatus.value; render(); });
els.fGroup.addEventListener('change', function () { state.fGroup = els.fGroup.value; render(); });
els.fEvidence.addEventListener('change', function () { state.fEvidence = els.fEvidence.value; render(); });
els.viewGroup.addEventListener('change', function () { state.viewGroup = els.viewGroup.value; render(); });
els.sortKey.addEventListener('change', function () { state.sortKey = els.sortKey.value; render(); });
els.sortDir.addEventListener('click', function () {
  state.sortDesc = !state.sortDesc;
  els.sortDir.textContent = state.sortDesc ? '降序 ↓' : '升序 ↑';
  render();
});
els.colorMode.addEventListener('change', function () { state.colorMode = els.colorMode.value; render(); });
els.reload.addEventListener('click', load);
els.eContent.addEventListener('input', markDraft);
els.eType.addEventListener('change', markDraft);
els.eStatus.addEventListener('change', markDraft);
els.saveBtn.addEventListener('click', save);
els.resetBtn.addEventListener('click', function () {
  if (state.edit.baseline) {
    state.edit.draft = Object.assign({}, state.edit.baseline);
    state.edit.status = 'clean';
    renderEditor(findRecord(state.selectedId));
  }
});
els.mobileToggle.addEventListener('click', function () {
  els.editor.classList.toggle('hidden');
});
document.addEventListener('keydown', function (e) {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); }
});
window.addEventListener('beforeunload', function (e) {
  if (state.edit.status === 'dirty' || state.edit.status === 'saving') {
    e.preventDefault(); e.returnValue = '';
  }
});

load();
})();
</script>
</body>
</html>
`;

  return { VIEWER_PAGE_HTML };
};

const coreFactory = (deps) => {
/**
 * PSM CLI 核心实现（源码维护版）。
 *
 * 本文件只导出 createCli 工厂：所有依赖（Node 内建模块、同目录存储模块、
 * 查看器服务与页面、发行信息）都由调用方显式注入，因此同一份业务实现既能
 * 被源码入口 scripts/memory.mjs 直接使用，也能被单文件产物 runtime-dist/psm-cli.js
 * 内联打包，不产生第二套存储逻辑。
 *
 * 交付形态与契约见 references/cli-contract.md。
 */
function createCli(deps) {
  // Node 内建模块。
  const { fs, path, crypto, process, http } = deps;
  // 单槽选址（4.0.0）：数据目录唯一为 .psm/；旧目录名 .project-self-memory/
  // 已彻底废弃，只在 .psm/ 缺失时被探测一次、且仅用于给出迁移提示。选址器必须
  // 由调用方注入（scripts/data-root.mjs），核心零 import 可被单文件打包。4.0.0
  // 起不再保留内置兜底实现——两份实现曾导致语义漂移，缺失注入即启动失败。
  if (typeof deps.selectDataRoot !== 'function') {
    throw Error('createCli 需要注入 selectDataRoot（见 scripts/data-root.mjs）');
  }
  const selectDataRoot = deps.selectDataRoot;
  // 同目录存储模块（命名空间直传，便于 preview 复用同一套核心）。
  const { store, lock, ledger, tags, cache } = deps;
  // 查看器服务与页面：preview 直接复用，不另造一套读写核心。
  const { server, page } = deps;
  // 发行信息：已知官方产物哈希与版本。
  const { release } = deps;
  // 运行形态：bundle 表示当前进程跑的是单文件产物。
  const { bundle, selfPath } = deps;
  // 任务召回 selection（recall 命令）：与 MemorySession 同一份语义。缺省由
  // 调用方注入 memory-retrieval / wiki-recall / memory-tokenizer 的组合，源码
  // 入口与单文件产物各自接线，保证 CLI 召回不出现第二套排序或边界实现。
  const {
    selectMemoryContext, selectLeanMemoryContext, parseStructuredStore, compileQuery,
    extractWikiLink, resolveWikiLink, locateWikiIndex, buildWikiRecall,
  } = deps.recall || {};
  // 显式 Wiki 写入（wiki save 命令）：提案绑定与落盘 IO 由调用方注入，
  // 核心零 import，源码入口与单文件产物共用同一份实现。
  const { createWikiSave } = deps.wikiSave || {};
  // 存储模块的具体导出：与源码入口的 import 列表一一对应。
  const {
    appendEvent, initializeLedger, inspectLedger, migrateLegacyScores,
    projectEvents, projectRecord, readLedger, recordVersion, validateLedger,
  } = ledger;
  const {
    GROUP_KEYS, RECORD_KEYS, STATUS, STORE_KEYS, TYPE_LABEL, TYPES,
    assertContentContract, canonicalId, contentContractErrors, escapeXml, issue,
    parseStore, serialize, timestamp, validateModel, writeErrors,
  } = store;
  const { acquireLockSync, acquireMemoryLockSync, atomicReplace } = lock;
  const { loadTagTaxonomy, normaliseTaxonomy, tagRecords, suggestTaxonomy } = tags;
  const {
    AUTOMATIC_EVIDENCE_KINDS, CACHE_OPS, CACHE_VERSION, PENDING_WARNING_THRESHOLD,
    cacheEventId, cachePaths, deriveStale, groupEntries, normaliseEntry,
    normaliseEvidence, payloadFingerprint, readCache, writeCache,
  } = cache;

  // 参数解析状态：由 run(argv) 每次调用重置。
  let raw = [];
  let args = [];
  let opt = () => null;
  let has = () => false;
  // recall 会话内最近一次 query：needCandidates 的索引排名复用（单命令单进程，
  // 不跨调用缓存成员资格——成员资格每次由 runRecallSelection 全量重算）。
  let lastQuery = '';

  const CONFIG_DEFAULT = {
    version: 1, auto_load: true, auto_save: true, auto_rate: true,
    load_mode: 'relevant', max_context_tokens: 4096, max_records: 24,
    min_confidence: 0, min_utility: 0, min_freshness: 0,
  };
  const die = (message) => { console.error(`PSM_ERROR: ${message}`); process.exit(1); };
  const json = (data) => console.log(JSON.stringify(data, null, 2));
  /**
   * 运行时绑定：单文件产物落在某项目的库目录内时（4.0.0 起只有 .psm/），该项
   * 目就是默认记忆库。用真实路径判定，指向全局产物的链接不会伪装成项目独立副本。
   */
  let boundRootCache;
  function boundProjectRoot() {
    if (boundRootCache !== undefined) return boundRootCache;
    boundRootCache = null;
    try {
      const real = fs.realpathSync(selfPath);
      const dir = path.dirname(real);
      if (path.basename(dir) === '.psm') boundRootCache = path.dirname(dir);
    } catch { /* 运行时文件不可读：按未绑定处理 */ }
    return boundRootCache;
  }
  /**
   * 项目解析优先级：显式 --project-root → 运行时绑定所属项目 → 启动 cwd。
   * 相对 --project-root 按启动 cwd 解析。
   *
   * 选址结果按项目根进程内缓存：单条命令里 paths() 会被调用数十次，而选址每次
   * 都要 lstat 探测目录形态。缓存只在显式失效后重算——写路径落盘前与
   * --expect-data-root 校验都会失效，因此乐观并发与「同名目录被换掉不能复用旧
   * 授权」的语义不变。
   */
  let pathsCache;
  function invalidatePaths() { pathsCache = undefined; }
  function paths() {
    if (pathsCache !== undefined) return pathsCache;
    const root = path.resolve(opt('--project-root') || boundProjectRoot() || process.cwd());
    const picked = selectDataRoot(root);
    const expected = opt('--expect-data-root');
    if (expected !== null && (deps.dataRootIdentity?.(root) !== expected || picked.dir !== JSON.parse(expected)[0])) {
      throw Error('PSM_CONFLICT: 所选库目录已变化，须重新预览并确认');
    }
    const base = picked.dir;
    pathsCache = {
      root, base,
      slot: picked.slot, legacyDir: picked.legacyDir ?? null,
      dataRootDiagnostics: picked.diagnostics,
      memory: path.join(base, 'memory.md'), config: path.join(base, 'config.yaml'),
    };
    return pathsCache;
  }
  /** 存储模块统一经 baseDir 覆盖使用同一选址库目录（锁/账本/cache/标签同库）。 */
  const baseOpt = () => ({ baseDir: paths().base });
  function contentInput() {
    const file = opt('--content-file');
    const value = file ? fs.readFileSync(path.resolve(file), 'utf8') : !process.stdin.isTTY ? fs.readFileSync(0, 'utf8') : null;
    if (!value?.trim()) throw Error('正文必须通过 --content-file 或标准输入提供');
    // 契约只约束“新正文”：去除外围空白（含文本文件末尾换行）后必须单行。
    // 历史多行正文与磁盘字节一致地重新提交时走 unchangedFor 路径豁免。
    assertContentContract(value);
    return value.trim();
  }

  /** Same as contentInput but allows resubmitting a record's own on-disk body verbatim. */
  function contentInputFor(model, recordId) {
    const file = opt('--content-file');
    const value = file ? fs.readFileSync(path.resolve(file), 'utf8') : !process.stdin.isTTY ? fs.readFileSync(0, 'utf8') : null;
    if (!value?.trim()) throw Error('正文必须通过 --content-file 或标准输入提供');
    const record = model.records.find((item) => item.id === recordId);
    const next = value.trim();
    if (record && next === String(record.content || '').trim()) return next; // no-op metadata-style update
    assertContentContract(value);
    return next;
  }

  function loadStore() { const file = paths().memory; if (!fs.existsSync(file)) throw Error('缺少 memory.md；先运行 init'); const model = withBaseline(parseStore(fs.readFileSync(file, 'utf8'))); model.records = tagRecords(model.records, loadTagTaxonomy(paths().root, baseOpt())); return model; }
  function mustWritable(model) { const errors = writeErrors(model); try { validateLedger(paths().root, baseOpt()); } catch (error) { errors.push(issue('evidence', error.message, { impact: 'fatal' })); } if (errors.length) throw Error(`拒绝写入损坏库: ${errors.map((x) => x.message).join('；')}`); }

  /**
   * Durable write path shared by every CLI command and (via the same factory
   * sources) the viewer server: lock → re-read → optimistic check → validate →
   * lock → atomic replace. A model that no longer matches the file on disk is
   * rejected as PSM_CONFLICT instead of silently overwriting another writer.
   */
  function save(model) {
    mustWritable(model);
    // 写前复核：真正落盘前重新判定库状态。库在检查之后被替换或损坏时拒绝写入，
    // 不落任何文件，也不补缺、不重置。选址缓存在这里显式失效——写路径不能用
    // 命令早期解析出的目录结论。
    invalidatePaths();
    requireWritableLibrary();
    syncProjections(model);
    const p = paths();
    const root = p.root;
    const file = p.memory;
    const lease = acquireMemoryLockSync(root, baseOpt());
    try {
      const onDisk = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
      const fresh = onDisk.length ? parseStore(onDisk.toString('utf8')) : null;
      if (!fresh || !fresh.store) throw Error('拒绝写入损坏库: 加锁后重读失败');
      // Optimistic concurrency: the model the caller edited must have been read
      // from this exact file. Compare next_id and per-record identity+content;
      // a mismatch means an external writer won the race.
      const before = new Map((fresh.records || []).map((r) => [r.id, `${r.type}|${r.status}|${r.content}`]));
      const edited = new Map(model.records.map((r) => [r.id, `${r.type}|${r.status}|${r.content}`]));
      const overlap = [...edited.keys()].filter((id) => before.has(id));
      const changedOverlap = overlap.filter((id) => before.get(id) !== edited.get(id));
      const removed = [...before.keys()].filter((id) => !edited.has(id));
      const baselineKnown = model.__baseline === shaBytes(onDisk);
      if (!baselineKnown) {
        // 保守策略（规格）：基线外任何字段（next_id、分组、分配、其他记录）被外部
        // 改动都返回冲突，而不是自动合并。
        const diverged = [];
        if (String(fresh.store.next_id) !== String(model.store.next_id)) diverged.push('next_id');
        const groupShape = (m) => JSON.stringify(m.groups || []) + '|' + (m.store.group_dimension || '');
        if (groupShape(fresh) !== groupShape(model)) diverged.push('groups');
        const freshAssign = new Map((fresh.records || []).map((r) => [r.id, r.group || null]));
        const assignChanged = model.records.filter((r) => freshAssign.has(r.id) && freshAssign.get(r.id) !== (r.group || null)).map((r) => r.id);
        if (assignChanged.length) diverged.push(`分组归属 ${assignChanged.join(', ')}`);
        if (diverged.length || changedOverlap.length || removed.length) {
          throw Error(`PSM_CONFLICT: memory.md 已被外部修改（${changedOverlap.concat(removed, diverged).join(', ') || '?'}）；重读后重试`);
        }
      }
      const bytes = Buffer.from(serialize(model), 'utf8');
      if (onDisk.equals(bytes)) return false; // no change: no rewrite
      atomicReplace(file, bytes);
      return true;
    } finally {
      lease.release();
    }
  }

  /** Stamp the baseline digest on a freshly loaded model (see save). */
  function withBaseline(model) { model.__baseline = shaBytes(fs.readFileSync(paths().memory)); return model; }

  /**
   * 乐观并发预检：模型基线必须仍与磁盘一致。
   * 用于「先写账本、后写记忆库」这类顺序：先在这里挡住并发改动，
   * 避免校验失败时账本已被改写。
   */
  function assertBaselineFresh(model) {
    const file = paths().memory;
    if (!fs.existsSync(file)) throw Error('PSM_CONFLICT: memory.md 已不存在；重读后重试');
    if (model.__baseline !== shaBytes(fs.readFileSync(file))) {
      throw Error('PSM_CONFLICT: memory.md 已被外部修改；重读后重试');
    }
  }
  function shaBytes(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
  function find(model, id) { const record = model.records.find((x) => x.id === id); if (!record) throw Error(`不存在记录: ${id}`); return record; }
  function newId(model) { const id = model.store.next_id; model.store.next_id = (BigInt(id) + 1n).toString().padStart(id.length, '0'); return id; }
  /**
   * CAS 预检（工单 07）：调用方声明「我读到的版本」，loadStore 之后立即比对；
   * 实际写入仍在 save() 的 memory.lock 内做基线复核。两个检查合起来保证
   * 「读取 → 确认 → 提交」窗口内的并发改动不会被旧预览覆盖。
   */
  function expectRecordVersion(model, id) {
    const expected = opt('--expect-version');
    if (expected === null) return;
    const record = find(model, id);
    const current = recordVersion(record);
    if (current !== expected) {
      throw Error(`PSM_VERSION_CONFLICT: 记录 ${id} 已并发变更（期望 ${expected}，现状 ${current}）；请重新预览确认`);
    }
  }

  // positive/negative/last_scored_at are compatibility projections.  The ledger
  // remains the only source of truth, including when an unrelated record is
  // written after an external evidence append.
  function syncProjections(model) {
    const ledger = readLedger(paths().root, baseOpt());
    for (const record of model.records) {
      const projection = projectEvents(ledger.events, record.id, recordVersion(record));
      record.positive = projection.positive;
      record.negative = projection.negative;
      record.last_scored_at = projection.last_scored_at;
    }
    return model;
  }

  function configText(config) { return `# psm 自动化配置，仅控制行为，不保存经验。
# 请通过 memory.mjs config 命令修改；未知、重复或非法值会使自动行为 fail-closed。

# Given：配置格式需要与当前运行时兼容。
# When：init、config reset 或 config repair 生成文件。
# Then：必须为 1；其他版本拒绝自动加载、保存和评分。
# 防回归：旧/未来 schema 被静默当作可用配置。
# 取值：固定为 1。参考值：1。
version: ${config.version}

# Given：任务开始且 store/ledger 校验通过。
# When：auto_load 为 true。
# Then：按 load_mode 和预算选择记忆；false 时不读取正文、不注入上下文。
# 防回归：关闭加载后 sentinel 仍进入 Agent payload。
# 取值：true | false。参考值：true；敏感或零上下文任务用 false。
auto_load: ${config.auto_load}

# Given：宿主显式提交且已确认的保存候选。
# When：auto_save 为 true。
# Then：仅把 verified、isNew、conflictFree 的 host 候选暂存到 cache；不直接写记忆库。
# 防回归：Agent 自报 conclusion 或未验证内容被自动写入。
# 取值：true | false。参考值：true；只读任务用 false。
auto_save: ${config.auto_save}

# Given：当前任务已加载某条记忆，宿主提交直接、可归因的结果。
# When：auto_rate 为 true。
# Then：把带方向的证据暂存为 cache 投票候选；不直接追加 evidence。
# 防回归：重试刷分、Agent 自述或旧版本证据改变当前分数。
# 取值：true | false。参考值：true；人工审核优先时用 false。
auto_rate: ${config.auto_rate}

# Given：auto_load 为 true。
# When：开始选择记忆。
# Then：off 不加载；relevant 仅加载相关记录；all 仅允许显式 maintenance/diagnostic 任务。
# 防回归：损坏配置或普通任务静默退回全量加载。
# off 特点：上下文占用为 0；适合敏感、纯业务或明确禁用记忆的任务。
# relevant 特点：先做相关性、质量和预算筛选；适合绝大多数日常任务，能减少无关历史。
# all 特点：读取所有 active 记录，排障/人工维护可完整查看；上下文成本最高，普通任务不可隐式启用。
# 取值：off | relevant | all。参考值：relevant。
load_mode: ${config.load_mode}

# Given：相关候选多于上下文可容纳内容。
# When：生成最终 Agent payload。
# Then：估算 token 总量不得超过此上限。
# 防回归：单次任务把全部历史记忆塞进上下文。
# 取值：正整数。参考值：4096；紧凑任务可用 1024 或 2048。
max_context_tokens: ${config.max_context_tokens}

# Given：通过相关性和质量门槛的记录多于需要。
# When：选择最终记忆列表。
# Then：选中记录数不得超过此上限。
# 防回归：短记录绕过 token 限制造成上下文主题过多。
# 取值：正整数。参考值：24；小任务可用 8 或 12。
max_records: ${config.max_records}

# Given：记录与当前任务相关。
# When：判断其当前版本是否有足够验证支持。
# Then：confidence 低于此阈值时排除并写入 selection audit。
# 防回归：低样本偶然成功压过长期已验证记录。
# 取值：0..1。参考值：0；需要更保守筛选时可用 0.25 或 0.5。
min_confidence: ${config.min_confidence}

# Given：记录与当前任务相关且具有当前版本评分。
# When：判断其历史实际使用价值。
# Then：utility 低于此阈值时排除并写入 selection audit。
# 防回归：历史上无效的记忆仅因相关而持续占用上下文。
# 取值：0..1。参考值：0；需要效果门槛时可用 0.25 或 0.5。
min_utility: ${config.min_utility}

# Given：记录属于会随时间变化的事实、经验或避坑。
# When：判断其是否仍可能有效。
# Then：freshness 低于此阈值时排除或进入复核；决策/约束不会仅因时间自动失效。
# 防回归：过时高分事实持续进入任务上下文。
# 取值：0..1。参考值：0；易变项目可用 0.25 或 0.5。
min_freshness: ${config.min_freshness}
  `; }
  function parseConfig(text, allowMissing = false) {
    const out = {}; const errors = [];
    const integerKeys = new Set(['max_context_tokens', 'max_records']);
    const floatKeys = new Set(['min_confidence', 'min_utility', 'min_freshness']);
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      const s = line.trim(); if (!s || s.startsWith('#')) continue;
      const m = s.match(/^([a-z_]+):\s*(\S+)\s*$/);
      if (!m || !Object.hasOwn(CONFIG_DEFAULT, m[1]) || Object.hasOwn(out, m[1])) {
        errors.push(issue('config', `配置非法、重复或未知键: ${s}`, { line: index + 1, impact: 'fatal' })); continue;
      }
      const [key, value] = [m[1], m[2]];
      if (key === 'version') out[key] = Number(value);
      else if (key.startsWith('auto_')) {
        if (value !== 'true' && value !== 'false') errors.push(issue('config', `布尔值只能为 true/false: ${key}`, { line: index + 1, impact: 'fatal' }));
        else out[key] = value === 'true';
      } else if (key === 'load_mode') {
        if (!['off', 'relevant', 'all'].includes(value)) errors.push(issue('config', `load_mode 只能为 off/relevant/all`, { line: index + 1, impact: 'fatal' }));
        else out[key] = value;
      } else if (integerKeys.has(key)) {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10000000) errors.push(issue('config', `${key} 必须是 1..10000000 的安全整数`, { line: index + 1, impact: 'fatal' }));
        else out[key] = parsed;
      } else if (floatKeys.has(key)) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) errors.push(issue('config', `${key} 必须是 0..1 的数字`, { line: index + 1, impact: 'fatal' }));
        else out[key] = parsed;
      }
    }
    if (out.version !== undefined && out.version !== 1) errors.push(issue('config', 'version 必须为 1', { impact: 'fatal' }));
    const missing = Object.keys(CONFIG_DEFAULT).filter((key) => !Object.hasOwn(out, key));
    if (!allowMissing && missing.length) errors.push(issue('config', `缺少配置键: ${missing.join(', ')}`, { impact: 'repairable' }));
    return { config: { ...CONFIG_DEFAULT, ...out }, errors, missing };
  }
  function loadConfig() { const file = paths().config; if (!fs.existsSync(file)) return { config: CONFIG_DEFAULT, errors: [issue('config', '缺少 config.yaml', { impact: 'repairable' })], missing: Object.keys(CONFIG_DEFAULT) }; return parseConfig(fs.readFileSync(file, 'utf8')); }

  // --- 库状态判定（只读）--------------------------------------------------
  // 普通路径既不建库也不修库：判定只读取已存在的文件，不创建目录、不写文件。
  // 状态供读路径降级（说明「未使用项目记忆」或只读诊断）与写路径门禁使用。
  const LIBRARY_CORE_FILES = ['config.yaml', 'memory.md', 'evidence.jsonl'];
  // 库内 .gitignore：缺失时创建；已存在普通文件原样保留；非普通文件（含链接）
  // 拒绝写入，避免沿链接写到项目外。dry-run 与真实 init 共用同一判定。
  const LIBRARY_GITIGNORE_FILE = '.gitignore';
  const LIBRARY_GITIGNORE = [
    '# PSM 运行时产物：锁与退役暂存区，不入版本库',
    'cache.jsonl',
    'cache.lock',
    'memory.lock',
    'evidence.lock',
    '',
  ].join('\n');
  // 记忆库目录里允许出现的已知产物；其余条目视为「来源不明」。
  const LIBRARY_KNOWN_ENTRIES = new Set([
    'config.yaml', 'memory.md', 'evidence.jsonl', 'tags.json',
    'cache.jsonl', 'cache.lock', 'memory.lock', 'evidence.lock',
    'psm-cli.js', 'view-memoery.js', 'backups',
    // 旧版本可能遗留 .psm/backups/；保留读取兼容，但不再创建或使用。
    LIBRARY_GITIGNORE_FILE,
    // 库内说明文件（spec §3.5，工单 14）：README 是可选文档，不是核心文件；
    // 它的存在不得把有效库判为来源不明，也不得被当成核心库。
    'README.md',
    // 接入中断凭据（工单 05）：存在即代表同一次接入未完成；成功后由执行阶段清除。
    'setup-resume.json',
    // 固定根 Wiki 目录（工单 13，spec §3.1）：正常 wiki/ 是有效库的可选目录，
    // 不因它的存在把有效库判为来源不明；核心缺失、损坏与真正不明条目仍按原门禁。
    'wiki',
  ]);
  const LIBRARY_LABELS = {
    missing: '缺库',
    unmigrated: '待迁移',
    half_initialized: '半初始化',
    corrupt: '核心损坏',
    valid: '有效库',
  };
  const LIBRARY_NEXT_STEP = {
    missing: '接入方法：显式运行 init 完成接入；本次任务继续独立进行，不猜测历史结论。',
    unmigrated: '迁移方法：运行 migrate-slot --preview 查看计划，确认后 migrate-slot --apply 搬迁到 .psm/。',
    half_initialized: '只读诊断：记忆库不完整，维护操作停止；请显式修复或清理该目录。',
    corrupt: '停用整库读写：不补缺、不重置；请用 diagnose 查看失败点。',
    valid: '记忆库可用。',
  };

  // 原子写入（memory-lock atomicReplace、memory-cache writeCache、saveTaxonomy）
  // 在库目录留下的瞬态临时文件形如 <正文目标>.psm-<pid>-<毫秒>.tmp。并发场景下
  // 另一个写入方的门禁扫描会看到它；归属只认「精确文件名形态 + 登记属主仍持有
  // 对应活跃锁」：文件名里的活 pid 本身不构成归属，无活跃锁背书的同形文件
  // （崩溃残留、无主文件）一律保持来源不明，fail closed。
  // runtime install/update 的 pid-only 形态（无 -<毫秒> 段）不匹配本形态，保持来源不明。
  const TEMP_SHAPE = /^(memory\.md|cache\.jsonl|tags\.json)\.psm-(\d{1,10})-(\d{1,16})\.tmp$/;

  /**
   * 判断一个同形临时文件是否被登记属主的活跃锁覆盖。
   * 锁映射：memory.md / tags.json → memory.lock，cache.jsonl → cache.lock。
   * 锁缺失、不可读或属主 pid 不匹配都判「无归属」；读锁不创建、不写入任何文件。
   */
  function tempCoveredByLock(base, match) {
    const lockName = match[1] === 'cache.jsonl' ? 'cache.lock' : 'memory.lock';
    let meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(base, lockName), 'utf8')); }
    catch { return false; }
    if (String(meta.pid) !== match[2]) return false;
    try { process.kill(meta.pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
  }

  /**
   * 判定当前项目的记忆库状态。
   * - missing：目录不存在或完全为空（两者都表示「未使用项目记忆」）。
   * - unmigrated：.psm/ 不存在但检测到已废弃的旧目录；读、写、召回全部停用，
   *   只给出迁移指引。4.0.0 起旧目录名不再是有效库标识。
   * - half_initialized：必要文件不全、配置键不全，或目录含来源不明的内容。
   * - corrupt：配置、正文或证据账本损坏；指出失败点，不补缺、不重置。
   * - valid：核心校验通过（零记录也算有效）；仅标签异常时只停用标签检索。
   */
  function libraryState() {
    const p = paths();
    const state = {
      state: 'missing', label: LIBRARY_LABELS.missing, failure_point: null,
      reasons: [], missing_files: [], unknown_entries: [],
      tags_enabled: true, tags_diagnostics: [], writable: false,
    };
    // 待迁移优先于其它判定：旧目录不是活动库，不能按缺库或损坏处理。
    const pending = p.dataRootDiagnostics.find((item) => item.severity === 'unmigrated');
    if (pending) {
      state.state = 'unmigrated'; state.label = LIBRARY_LABELS.unmigrated;
      state.failure_point = '目录';
      state.reasons.push(`${pending.dir}：${pending.issue}`);
      state.migration_source = pending.dir;
      return state;
    }
    const unsafe = p.dataRootDiagnostics.find((item) => item.severity === 'unusable');
    if (unsafe) {
      state.state = 'corrupt'; state.label = LIBRARY_LABELS.corrupt; state.failure_point = '目录';
      state.reasons.push(`${unsafe.dir}：${unsafe.issue}`);
      return state;
    }
    if (!fs.existsSync(p.base)) {
      state.reasons.push('记忆库目录不存在');
      state.missing_files = [...LIBRARY_CORE_FILES];
      return state;
    }
    let entries = [];
    try { entries = fs.readdirSync(p.base); }
    catch (error) {
      state.state = 'corrupt'; state.label = LIBRARY_LABELS.corrupt; state.failure_point = '目录';
      state.reasons.push(`记忆库目录不可读: ${error.message}`);
      return state;
    }
    if (!entries.length) {
      // 完全为空等同缺库：任务继续独立进行，维护停止。
      state.reasons.push('记忆库目录为空');
      state.missing_files = [...LIBRARY_CORE_FILES];
      return state;
    }
    // 来源不明判定：同形瞬态临时文件只有在「精确形态 + 登记属主持活跃锁」时豁免
    // （并发写入窗口）；其余一律保持来源不明，不按前缀或活 pid 放行。
    state.unknown_entries = entries.filter((name) => {
      if (LIBRARY_KNOWN_ENTRIES.has(name)) return false;
      const match = TEMP_SHAPE.exec(name);
      if (!match) return true;
      return !tempCoveredByLock(p.base, match);
    });
    state.missing_files = LIBRARY_CORE_FILES.filter((name) => !fs.existsSync(path.join(p.base, name)));

    const config = loadConfig();
    const configFatal = config.errors.filter((x) => x.impact === 'fatal');
    const configIncomplete = config.errors.filter((x) => x.impact !== 'fatal' && x.message !== '缺少 config.yaml');
    let storeBroken = null;
    let ledgerBroken = null;
    if (!state.missing_files.includes('memory.md')) {
      try {
        const model = parseStore(fs.readFileSync(p.memory, 'utf8'));
        const fatal = validateModel(model).filter((x) => x.kind === 'store' && x.impact === 'fatal');
        if (!model.store) storeBroken = '正文缺少可解析的 psm-store 结构';
        else if (fatal.length) storeBroken = fatal.map((x) => x.message).join('；');
      } catch (error) { storeBroken = error.message; }
    }
    if (!state.missing_files.includes('evidence.jsonl')) {
      try {
        const ledgerState = readLedger(p.root, { required: false, ...baseOpt() });
        if (ledgerState.errors?.length) ledgerBroken = ledgerState.errors.map((x) => x.message).join('；');
      } catch (error) { ledgerBroken = error.message; }
    }
    const corruptSignals = [];
    if (configFatal.length) corruptSignals.push({ point: '配置', message: configFatal.map((x) => x.message).join('；') });
    if (storeBroken) corruptSignals.push({ point: '正文', message: storeBroken });
    if (ledgerBroken) corruptSignals.push({ point: '证据账本', message: ledgerBroken });
    const halfSignals = [];
    if (state.missing_files.length) halfSignals.push(`必要文件不全：缺少 ${state.missing_files.join('、')}`);
    if (configIncomplete.length) halfSignals.push(`配置键不全：${configIncomplete.map((x) => x.message).join('；')}`);
    if (state.unknown_entries.length) halfSignals.push(`记忆库目录含来源不明的内容：${state.unknown_entries.join('、')}`);
    if (corruptSignals.length) {
      state.state = 'corrupt'; state.label = LIBRARY_LABELS.corrupt;
      state.failure_point = corruptSignals[0].point;
      state.reasons = corruptSignals.map((x) => `${x.point}：${x.message}`);
    } else if (halfSignals.length) {
      state.state = 'half_initialized'; state.label = LIBRARY_LABELS.half_initialized;
      state.reasons = halfSignals;
    } else {
      state.state = 'valid'; state.label = LIBRARY_LABELS.valid;
    }
    // 仅可选标签异常：只停用标签检索，普通检索与读写照常。
    const taxonomy = loadTagTaxonomy(p.root, baseOpt());
    state.tags_enabled = taxonomy.enabled !== false;
    state.tags_diagnostics = taxonomy.diagnostics || [];
    state.writable = state.state === 'valid';
    return state;
  }

  /** 库状态的用户可见说明（缺库时给出接入方法，其余状态指出停用范围）。 */
  function libraryNotice(state) {
    if (state.state === 'missing') {
      return '未使用项目记忆库（目录不存在或为空）。接入方法：显式运行 init 完成接入；本次任务继续独立进行，不猜测历史结论。';
    }
    if (state.state === 'unmigrated') {
      return `检测到已废弃的旧库目录，记忆未读取：${state.reasons.join('；')}。先运行 migrate-slot --preview 查看迁移计划，确认后 --apply 搬迁到 .psm/。`;
    }
    if (state.state === 'half_initialized') {
      return `记忆库不完整，仅提供只读诊断：${state.reasons.join('；')}。维护操作已停止。`;
    }
    if (state.state === 'corrupt') {
      return `记忆库已停用（失败点 ${state.failure_point}）：${state.reasons.join('；')}。不补缺、不重置。`;
    }
    return '记忆库可用。';
  }

  /** 库不可用时的统一措辞：指出失败点与停用范围，不补缺、不重置。 */
  function libraryGateError(state, action) {
    if (state.state === 'missing') {
      return Error(`${action}：未使用项目记忆库（记忆库目录不存在或为空）。${LIBRARY_NEXT_STEP.missing} 维护操作已停止。`);
    }
    if (state.state === 'unmigrated') {
      return Error(`${action}：检测到已废弃的旧库目录，4.0.0 起不再识别。${state.reasons.join('；')}。${LIBRARY_NEXT_STEP.unmigrated}`);
    }
    if (state.state === 'half_initialized') {
      return Error(`${action}：记忆库不完整（只读诊断）。${state.reasons.join('；')}。不补缺、不重置；请先显式修复或清理该目录。`);
    }
    return Error(`${action}：记忆库已损坏（失败点 ${state.failure_point}）。${state.reasons.join('；')}。不补缺、不重置；请用 diagnose 查看失败点。`);
  }

  /**
   * 写路径门禁：只有「有效库」允许写入记忆正文、证据账本、暂存区与配置键。
   * 其它状态一律拒绝，并且拒绝发生在任何落盘动作之前。
   * 写前复核（save 等真正落盘的入口）会重新判定状态，库被替换或损坏时同样拒绝。
   */
  function requireWritableLibrary() {
    const state = libraryState();
    if (state.state === 'valid') return state;
    throw libraryGateError(state, '拒绝写入');
  }

  /** 显式维护命令的前置门禁：库必须已存在，维护命令不得顺带建库。 */
  function requireLibraryPresent(command) {
    const state = libraryState();
    if (state.state === 'missing' || state.state === 'unmigrated') throw libraryGateError(state, `拒绝${command}`);
    return state;
  }

  /**
   * 显式修复类命令（init / evidence migrate）的门禁：
   * 缺库只允许 init 接入，半初始化允许补齐缺失文件，核心损坏一律拒绝。
   * 待迁移一律拒绝——旧目录里的数据尚未搬迁，init 不得在它旁边建一份空库。
   */
  function requireRepairableLibrary(command) {
    const state = libraryState();
    if (state.state === 'unmigrated') throw libraryGateError(state, `拒绝${command}`);
    if (state.state === 'missing') {
      if (command === 'init') return state;
      throw libraryGateError(state, `拒绝${command}`);
    }
    if (state.state === 'corrupt') throw libraryGateError(state, `拒绝${command}`);
    return state;
  }

  function initialize() {
    const p = paths();
    // 显式初始化只在缺库（接入）或半初始化（补齐缺失文件）时补文件；
    // 核心损坏时拒绝，不补缺、不重置。
    requireRepairableLibrary('init');
    // 库内 .gitignore：缺失时创建；已存在普通文件原样保留；非普通文件（含链接）
    // 拒绝写入，避免沿链接写到项目外。dry-run 与真实 init 共用同一判定。
    const libIgnoreFile = path.join(p.base, LIBRARY_GITIGNORE_FILE);
    let libIgnoreStat = null;
    try { libIgnoreStat = fs.lstatSync(libIgnoreFile); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (libIgnoreStat && (!libIgnoreStat.isFile() || libIgnoreStat.isSymbolicLink())) {
      throw Error(`库内 ${LIBRARY_GITIGNORE_FILE} 已存在但不是普通文件，拒绝写入`);
    }
    // setup 恢复通道（--dry-run）：输出本次 init 拟创建文件的确定性内容摘要，
    // 零写入；摘要与真正落盘走同一份初始化器字面量，供接入凭据核对用。
    if (has('--dry-run')) {
      const planTargets = [
        { path: 'config.yaml', content: configText(CONFIG_DEFAULT) },
        { path: 'memory.md', content: '<!-- <psm-store version="1" next_id="0001" group_dimension="" /> -->\n' },
        { path: 'evidence.jsonl', content: '' },
        { path: LIBRARY_GITIGNORE_FILE, content: LIBRARY_GITIGNORE },
      ];
      return json({
        command: 'init-plan',
        base: p.base,
        targets: planTargets.map((t) => {
          const bytes = Buffer.from(t.content, 'utf8');
          return { path: t.path, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
        }),
      });
    }
    fs.mkdirSync(p.base, { recursive: true }); if (!fs.existsSync(p.config)) fs.writeFileSync(p.config, configText(CONFIG_DEFAULT)); if (!fs.existsSync(p.memory)) fs.writeFileSync(p.memory, '<!-- <psm-store version="1" next_id="0001" group_dimension="" /> -->\n'); initializeLedger(p.root, baseOpt());
    if (!libIgnoreStat) fs.writeFileSync(libIgnoreFile, LIBRARY_GITIGNORE);
    // setup 通道（--no-gitignore）：只建必要库文件，不增删项目根 .gitignore（spec §3.4
    // 禁止接入流程改写旧暂存忽略项）；库内 .gitignore 照常创建。legacy 裸 init 保持写 cache 屏蔽块。
    if (!has('--no-gitignore')) ensureCacheIgnored(p.root);
    console.log('PSM_INITIALIZED');
  }

  // --- 项目运行时部署与升级 -----------------------------------------------
  // 运行时是单个自包含文件 psm-cli.js，承载全部业务命令与 preview。部署与升级
  // 都需要用户明确要求：普通 init/read/validate/preview 不构成部署授权。
  // 官方识别基于「发行文件字节哈希」，不信任待更新文件自报版本；哈希只用于
  // 识别已知产物，不是可独立认证来源的签名机制。
  const RUNTIME_FILE = 'psm-cli.js';

  /**
   * 官方产物以 LF 形态发布。哈希按发布形态计算：先归一化行尾再取摘要，
   * 避免 Windows 检出（autocrlf）把 CRLF 副本误判成非官方内容。
   */
  function publishedSha(file) {
    return shaBytes(Buffer.from(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), 'utf8'));
  }

  /** 官方发行物位置：单文件产物自身；源码入口指向同一发行目录的构建产物。 */
  function distributionPath() {
    return bundle
      ? path.resolve(selfPath)
      : path.resolve(path.dirname(selfPath), '..', 'runtime-dist', RUNTIME_FILE);
  }
  function runtimeTarget() { return path.join(paths().base, RUNTIME_FILE); }
  function knownRuntimeHashes() { return (release && release.knownRuntimeHashes) || []; }
  function currentRuntimeHash() {
    const source = distributionPath();
    return fs.existsSync(source) ? publishedSha(source) : null;
  }
  function runtimeState() {
    const target = runtimeTarget();
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return { exists: false, symlink: false, hash: null, official: false, up_to_date: false };
    const symlink = stat.isSymbolicLink();
    const hash = stat.isFile() && !symlink ? publishedSha(target) : null;
    const current = currentRuntimeHash();
    const official = hash ? (hash === current || knownRuntimeHashes().includes(hash)) : false;
    return { exists: true, symlink, hash, official, up_to_date: hash !== null && hash === current };
  }
  function runtimeInstall() {
    const selected = paths();
    if (selected.dataRootDiagnostics.some((item) => item.severity === 'unusable')) throw Error('PSM_RUNTIME_REFUSED: 库目录不可安全使用');
    const source = distributionPath();
    if (!fs.existsSync(source)) throw Error(`PSM_RUNTIME_REFUSED: 发行产物缺失 ${source}；请先构建 runtime-dist/${RUNTIME_FILE}`);
    const target = runtimeTarget();
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink()) throw Error('PSM_RUNTIME_REFUSED: 目标是符号链接，拒绝写入');
      const hash = stat.isFile() ? publishedSha(target) : null;
      if (hash && hash === currentRuntimeHash()) { console.log('PSM_RUNTIME_CURRENT: 已是当前官方产物，无需变更'); return; }
      throw Error('PSM_RUNTIME_REFUSED: 目标已存在且不是当前官方产物，保持原样；请使用 runtime update（仅升级官方旧版）或人工处理');
    }
    fs.mkdirSync(paths().base, { recursive: true });
    const temp = `${target}.psm-${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, fs.readFileSync(source));
      fs.renameSync(temp, target);
    } catch (error) {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
      throw error;
    }
    console.log(`PSM_RUNTIME_INSTALLED: ${target}`);
  }
  function runtimeStatus() {
    const state = runtimeState();
    const diagnostics = [];
    if (!state.exists) diagnostics.push('项目尚未部署运行时副本');
    else if (state.symlink) diagnostics.push('目标是符号链接，不视为项目独立副本');
    else if (!state.official) diagnostics.push('目标内容与已知官方产物哈希不符（可能是本地修改）');
    else if (!state.up_to_date) diagnostics.push('目标是官方旧版，可显式升级');
    json({
      exists: state.exists,
      symlink: state.symlink,
      hash: state.hash,
      official: state.official,
      up_to_date: state.up_to_date,
      target: runtimeTarget(),
      distribution: distributionPath(),
      runtime_version: (release && release.runtimeVersion) || null,
      diagnostics,
    });
  }
  function runtimeUpdate() {
    const selected = paths();
    if (selected.dataRootDiagnostics.some((item) => item.severity === 'unusable')) throw Error('PSM_RUNTIME_REFUSED: 库目录不可安全使用');
    const source = distributionPath();
    if (!fs.existsSync(source)) throw Error(`PSM_RUNTIME_REFUSED: 发行产物缺失 ${source}；请先构建 runtime-dist/${RUNTIME_FILE}`);
    const target = runtimeTarget();
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) throw Error('PSM_RUNTIME_REFUSED: 项目未部署运行时副本；请先运行 runtime install');
    if (stat.isSymbolicLink()) throw Error('PSM_RUNTIME_REFUSED: 目标是符号链接，拒绝覆盖');
    if (!stat.isFile()) throw Error('PSM_RUNTIME_REFUSED: 目标不是普通文件，拒绝覆盖');
    const hash = publishedSha(target);
    const current = currentRuntimeHash();
    if (hash === current) { console.log('PSM_RUNTIME_CURRENT: 已是当前官方产物，无需变更'); return; }
    if (!knownRuntimeHashes().includes(hash)) {
      throw Error('PSM_RUNTIME_REFUSED: 目标不是已知官方旧产物（可能已本地修改），拒绝覆盖');
    }
    const temp = `${target}.psm-${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, fs.readFileSync(source));
      fs.renameSync(temp, target);
    } catch (error) {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
      throw error;
    }
    console.log(`PSM_RUNTIME_UPDATED: ${target}`);
  }
  function runtimeCommand() {
    const sub = args[1] || 'status';
    if (sub === 'install') return runtimeInstall();
    if (sub === 'status') return runtimeStatus();
    if (sub === 'update') return runtimeUpdate();
    throw Error('未知 runtime 子命令');
  }

  // --- preview（统一 Web 查看器入口）---------------------------------------
  // 复用既有查看器服务与页面：同一套存储核心、锁、乐观并发与安全边界。
  // 缺库或损坏库保持只读诊断，不隐式 init、修复或迁移。
  async function preview() {
    const portFlag = args.indexOf('--port');
    const port = portFlag >= 0 ? Number(args[portFlag + 1]) : 0;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error('PSM_VIEWER_ERROR: --port 必须是 0..65535 的整数');
      process.exit(1);
    }
    // 默认用系统默认浏览器打开带令牌的地址；--no-open 或 PSM_VIEWER_OPEN=0 禁止，
    // PSM_VIEWER_OPEN=echo 只打印地址（无头环境与测试诊断用）。
    const openMode = process.env.PSM_VIEWER_OPEN === 'echo'
      ? 'echo'
      : (args.includes('--no-open') || process.env.PSM_VIEWER_OPEN === '0' ? '' : 'open');
    const selected = paths();
    const unsafe = selected.dataRootDiagnostics.find((item) => item.severity === 'unusable');
    if (unsafe) throw Error(`${unsafe.dir}：${unsafe.issue}`);
    const root = selected.root;
    const token = crypto.randomBytes(32).toString('hex');
    const { server: httpServer } = server.createViewerServer({
      fs, path, crypto, http, store, lock, ledger, tags, cache,
      projectRoot: root, token, pageHtml: page.VIEWER_PAGE_HTML,
      // 统一选址（工单 14）：查看器读同一库（记忆、账本、缓存、标签、锁同库）。
      baseDir: selected.base,
      rootUnchanged: deps.dataRootIdentity ? (() => {
        const expected = deps.dataRootIdentity(root);
        return () => Boolean(expected) && deps.dataRootIdentity(root) === expected;
      })() : undefined,
    });
    try {
      await new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, '127.0.0.1', resolve);
      });
    } catch (error) {
      console.error(`PSM_VIEWER_ERROR: ${error.code === 'EADDRINUSE' ? '端口被占用' : error.message}`);
      process.exit(1);
    }
    const url = 'http://127.0.0.1:' + httpServer.address().port + '/#token=' + token;
    console.log('PSM_VIEWER_URL: ' + url);
    console.log('记忆目录: ' + paths().base);
    console.log('只监听本机回环；停止服务请按 Ctrl+C。');
    if (openMode) launchBrowser(url, openMode);
    return new Promise(() => {}); // 前台长驻：由 HTTP 服务持有事件循环
  }
  function launchBrowser(url, openMode) {
    if (openMode === 'echo') { console.log('PSM_VIEWER_OPEN_URL: ' + url); return; }
    const command = process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '""', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore', shell: false });
      child.on('error', () => console.log('PSM_VIEWER_OPEN_FAILED: 请手动复制上方地址到浏览器'));
      child.unref();
    }).catch(() => console.log('PSM_VIEWER_OPEN_FAILED: 请手动复制上方地址到浏览器'));
  }

  // --- 旧独立查看器（保留兼容，不再部署）---------------------------------
  // 旧产物 view-memoery.js 原字节保留、可自行运行；新版 init 不再部署它，
  // 写命令进入弃用分支并明确未执行，不以其它部署冒充成功。
  function legacyViewerSource() {
    return path.resolve(path.dirname(selfPath), '..', 'viewer-dist', 'view-memoery.js');
  }
  function legacyViewerState() {
    const target = path.join(paths().base, 'view-memoery.js');
    const source = legacyViewerSource();
    const current = fs.existsSync(source) ? publishedSha(source) : null;
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return { exists: false, symlink: false, hash: null, official: false, current, up_to_date: false };
    const symlink = stat.isSymbolicLink();
    const hash = stat.isFile() && !symlink ? publishedSha(target) : null;
    // 官方判定与 runtime status 同一语义（工单10 对齐）：发行物自身即当前官方
    // 产物；已知列表识别的是「官方旧版」。缺 hash===current 分支会把未发布期的
    // 当前产物误判成「无法判定官方版本」。
    const official = hash ? (hash === current || ((release && release.knownViewerHashes) || []).includes(hash)) : false;
    return { exists: true, symlink, hash, official, current, up_to_date: hash !== null && current !== null && hash === current };
  }
  function viewerCommand() {
    const sub = args[1] || 'status';
    if (sub === 'status') {
      const state = legacyViewerState();
      const diagnostics = ['旧独立查看器部署已弃用：统一 preview 无需部署脚本'];
      if (state.exists && !state.official) diagnostics.push('旧查看器内容与已知官方产物哈希不符，无法判定官方版本');
      return json({ ...state, deprecated: true, diagnostics });
    }
    if (sub === 'install' || sub === 'update') {
      console.error('PSM_VIEWER_DEPRECATED: 旧独立查看器部署/升级已弃用，未执行任何变更');
      console.error('迁移方向：用 preview 启动统一查看器（无需部署）；确需项目独立运行时用 runtime install。');
      process.exit(1);
    }
    throw Error('未知 viewer 子命令');
  }

  function validate() { const config = loadConfig(); let store; try { store = loadStore(); validateLedger(paths().root, baseOpt()); } catch (e) { die(e.message); } const errors = [...config.errors, ...validateModel(store)]; if (errors.length) die(errors.map((x) => `${x.kind}: ${x.message}`).join('\n')); console.log('PSM_VALID'); }
  function diagnose() { const library = libraryState(); const config = loadConfig(); let model; let evidenceError = null; try { model = loadStore(); try { validateLedger(paths().root, baseOpt()); } catch (error) { evidenceError = issue('evidence', error.message, { impact: 'fatal' }); } } catch (e) { return json({ library_state: library.state, library_reasons: library.reasons, config: config.errors, store: [issue('store', e.message, { impact: 'fatal' })], group: [], record: [], legacy: [], evidence: [], valid_records: 0, write_safe: false }); } const errors = writeErrors(model); if (evidenceError) errors.push(evidenceError); const by = (kind) => errors.filter((x) => x.kind === kind); const badIds = new Set(by('record').map((x) => x.id)); json({ library_state: library.state, library_reasons: library.reasons, config: config.errors, store: by('store'), group: by('group'), record: by('record'), legacy: model.legacy.map((content, index) => ({ line: index + 1, content })), evidence: by('evidence'), tags: loadTagTaxonomy(paths().root, baseOpt()).diagnostics, valid_records: Math.max(0, model.records.filter((x) => !badIds.has(x.id)).length), write_safe: errors.length === 0 && library.state === 'valid' }); }
  /**
   * 只读库状态查询：任何时候都可执行，不创建、不修改任何文件。
   * 宿主与用户据此判断「该继续独立工作」还是「该停用记忆」。
   */
  function libraryStatus() {
    const state = libraryState();
    json({
      state: state.state,
      label: state.label,
      writable: state.writable,
      failure_point: state.failure_point,
      reasons: state.reasons,
      missing_files: state.missing_files,
      unknown_entries: state.unknown_entries,
      tags_enabled: state.tags_enabled,
      tags_diagnostics: state.tags_diagnostics,
      notice: libraryNotice(state),
      next_step: LIBRARY_NEXT_STEP[state.state],
      data_root: paths().base,
      migration_source: state.migration_source ?? null,
    });
  }

  // --- recall（任务召回，只读；CLI 版 MemorySession.beginTask 投影）---------
  // 裸命令默认输出正文文本；只有显式 --json 走旧 JSON 契约。
  // --lean 与裸命令同义，保留为兼容别名；--list 仍是候选简表入口。
  // 定向读页每次按所选模式重算候选，不复用旧的读取资格。
  const RECALL_WIKI_NEEDS = new Set(['short', 'procedure', 'major-change']);
  const RECALL_WIKI_PAGES = 3;
  const RECALL_PAGE_MAX_BYTES = 64 * 1024;
  const RECALL_INDEX_LINK = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;

  function parseRecallKnown(value) {
    const known = new Map();
    for (const item of value.split(',')) {
      const match = /^(\d+)@([A-Za-z0-9_-]{3})$/u.exec(item);
      if (match?.[0] !== item || !canonicalId(match[1])) {
        throw Error('--known 需要逗号分隔的 <id@version,...>；版本必须为 3 位 Base64URL（区分大小写），旧清单请用 --incremental 重新召回');
      }
      const [, id, version] = match;
      if (known.has(id)) throw Error(`--known 不允许重复编号: ${id}`);
      known.set(id, version);
    }
    return known;
  }

  /**
   * 解析 recall 参数：选项必须在 `--` 之前，query 是 `--` 后单个位置参数。
   * 显式哨兵保证 flag 样正文（`-g`、`--setup` 开头）永不被当选项解析。
   * known 为 null 时保持旧输出；空 Map 表示增量模式首轮。
   */
  function parseRecallArgs() {
    const sentinel = args.indexOf('--');
    if (sentinel < 0) throw Error('recall 需要 `--` 哨兵与任务正文：recall [--json | --list | --incremental] [--known <id@version,...>] [--wiki-need …] [--no-load] -- <正文>');
    // 选项解析用 args 剥去命令名（'recall'）后的前缀；正文用 raw 哨兵后
    // 原样拼接，保证 flag 样正文不经任何二次解析。
    const flags = args.slice(1, sentinel);
    const body = raw.slice(raw.indexOf('--') + 1).join(' ').trim();
    if (!body) throw Error('`--` 之后必须有非空任务正文');
    const values = new Map();
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i];
      if (values.has(flag)) throw Error(`重复 recall 选项: ${flag}`);
      if (['--wiki-need', '--wiki-page', '--known'].includes(flag)) {
        const value = flags[++i];
        if (!value || value.startsWith('--')) throw Error(`${flag} 需要取值`);
        values.set(flag, value);
      } else if (['--no-load', '--json', '--lean', '--list', '--incremental'].includes(flag)) values.set(flag, true);
      else throw Error(`未知 recall 选项: ${flag}`);
    }
    const wikiNeed = values.get('--wiki-need') ?? 'short';
    if (!RECALL_WIKI_NEEDS.has(wikiNeed)) throw Error('--wiki-need 只能是 short、procedure 或 major-change');
    const wikiPage = values.get('--wiki-page') ?? null;
    const list = values.has('--list');
    const explicitJson = values.has('--json');
    const explicitLean = values.has('--lean');
    const incremental = values.has('--incremental') || values.has('--known');
    if (incremental && (explicitJson || list || wikiPage !== null)) {
      throw Error('--incremental / --known 不与 --json、--list 或 --wiki-page 组合');
    }
    if (explicitJson && explicitLean) throw Error('--json 不与 --lean 组合；文本已是默认，无需 --lean');
    if (list && (explicitJson || explicitLean || wikiPage !== null)) throw Error('--list 不与 --json、--lean 或 --wiki-page 组合');
    const known = values.has('--known') ? parseRecallKnown(values.get('--known')) : incremental ? new Map() : null;
    // 默认文本；仅显式 --json 走 JSON。--lean 保留为兼容别名。
    return { wikiNeed, wikiPage, noLoad: values.has('--no-load'), list, lean: !explicitJson, known, query: body };
  }

  /** 只读有界读页（64 KiB；超限/读不完整返回 null，不截断交付）。 */
  function readBoundedWikiPage(file) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > RECALL_PAGE_MAX_BYTES) return null;
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!read) break;
        offset += read;
      }
      const end = fs.fstatSync(fd);
      if (offset !== stat.size || end.size !== stat.size || end.mtimeMs !== stat.mtimeMs) return null;
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /**
   * 索引排名：复用短记忆分词规则（compileQuery），按行内链接标题+摘要打分。
   * 与 claude-host 旧实现同语义；候选按固定根+双重 realpath 边界解析。
   */
  function rankRecallWikiIndex(query, indexFile, indexContent, projectRoot) {
    const relevance = compileQuery(query);
    const ranked = [];
    for (const line of indexContent.split(/\r?\n/)) {
      const links = Array.from(line.matchAll(RECALL_INDEX_LINK));
      for (const [i, match] of links.entries()) {
        const [literal, label, link] = match;
        if (/^(?:[\\/]|[a-z][a-z0-9+.-]*:)/i.test(link) || path.extname(link).toLowerCase() !== '.md') continue;
        const prefix = i === 0 ? line.slice(0, match.index) : '';
        const summary = line.slice(match.index + literal.length, links[i + 1]?.index);
        const { score, hasTask } = relevance({ content: `${prefix} ${label} ${summary}` });
        if (hasTask && score > 0) ranked.push({ label, link, score });
      }
    }
    ranked.sort((a, b) => b.score - a.score);
    const memoryPath = path.join(paths().base, 'memory.md');
    const seen = new Set([path.resolve(indexFile)]);
    const candidates = [];
    for (const { label, link } of ranked) {
      const resolution = resolveWikiLink(memoryPath, `wiki/${link}`, { projectRoot });
      if (!resolution.followable || seen.has(resolution.realTarget)) continue;
      seen.add(resolution.realTarget);
      candidates.push({ label, link, realTarget: resolution.realTarget });
      if (candidates.length === RECALL_WIKI_PAGES) break;
    }
    return candidates;
  }

  /**
   * 重跑一次完整 selection（同 query/need/config），返回 { payload, candidates }，
   * 正文召回额外返回内部 records 供文本投影；JSON 不公开该字段。
   * 与 MemorySession.beginTask 相同的降级链：--no-load / 缺库 / 损坏 / 配置关
   * 全部如实报告，不猜、不建库、不修复。零命中回退条件与 claude-host 旧
   * wikiFallbackAvailable 同语义。
   */
  function runRecallSelection(query, wikiNeed, noLoad, { list, lean }) {
    const p = paths();
    const memoryPath = path.join(p.base, 'memory.md');
    const base = {
      memoryContext: '',
      selectionAudit: null,
      library: null,
      wiki: { need: wikiNeed, skipped: false, candidates: [], index: null, supersession: null },
    };
    if (noLoad) {
      // --no-load：跳过库探测与召回（与 beginTask probeSkipped 同语义），无库状态声明。
      base.wiki.skipped = true;
      return { payload: base, candidates: [] };
    }
    const library = libraryState();
    base.library = {
      state: library.state, label: library.label, writable: library.writable,
      failure_point: library.failure_point, reasons: library.reasons,
      notice: libraryNotice(library), next_step: LIBRARY_NEXT_STEP[library.state],
    };
    let policy = { auto_load: true };
    if (library.state !== 'valid') {
      // 缺库/半初始化/损坏：停用短记忆召回（psmUsed:false）。Wiki 按需候选仅
      // 在宿主显式 procedure / major-change 时提供（wiki-recall.md onDemand 语义：
      // short 够用不读 Wiki；invalid 库不得借零命中回退自动搜索引）。
      policy.auto_load = false;
      const wiki = buildWikiRecall({ memoryPath, records: [], projectRoot: p.root, need: wikiNeed, skipped: true });
      wiki.onDemand = library.state !== 'missing';
      wiki.psmUsed = false;
      const onDemand = wikiNeed !== 'short' ? onDemandWikiCandidates(query, p) : [];
      base.wiki = { ...wiki, need: wikiNeed, candidates: onDemand.map(({ label, link }) => ({ label, link })) };
      base.wiki.skipped = false;
      return { payload: base, candidates: onDemand };
    }
    const parsedConfig = loadConfig();
    if (parsedConfig.errors.length) {
      // 配置损坏：fail-closed（与 resolvePolicy 失败路径同语义）；同样仅在
      // 显式 procedure / major-change 时给按需候选。
      policy.auto_load = false;
      base.recallReadFailed = true;
      base.wiki = { need: wikiNeed, skipped: false, candidates: [], index: null, supersession: null, reason: '配置无效，停用短记忆召回' };
      const onDemand = wikiNeed !== 'short' ? onDemandWikiCandidates(query, p) : [];
      base.wiki.candidates = onDemand.map(({ label, link }) => ({ label, link }));
      return { payload: base, candidates: onDemand };
    }
    const retrieval = parsedConfig.config;
    // 配置级 auto_load=false（或 --no-load 之外的读禁用）：停用自动 Wiki——
    // 零命中回退与索引排名都不触发（「read-only requiring no-load/config-disabled
    // to suppress automatic Wiki」）。
    const loadEnabled = retrieval.auto_load !== false && policy.auto_load;
    let selection = { records: [], memoryContext: '', audit: null };
    let listed = { candidates: [], status: loadEnabled ? 'read-failed' : 'skipped' };
    let listedRecords = [];
    if (loadEnabled) {
      try {
        const model = parseStore(fs.readFileSync(memoryPath, 'utf8'));
        // 与 CLI read 同口径过滤：结构化校验不过的记录不得进入候选。
        const issues = validateModel(model);
        const fatal = issues.filter((x) => x.impact === 'fatal');
        if (fatal.length) throw Error(fatal.map((x) => x.message).join('；'));
        const invalid = new Set(issues.filter((x) => x.kind === 'record').map((x) => x.id));
        const usable = model.records.filter((x) => !invalid.has(x.id));
        const tagged = tagRecords(usable, loadTagTaxonomy(p.root, baseOpt()));
        const options = {
          load_mode: retrieval.load_mode, max_context_tokens: retrieval.max_context_tokens,
          max_records: retrieval.max_records, min_confidence: retrieval.min_confidence,
          min_utility: retrieval.min_utility, min_freshness: retrieval.min_freshness,
        };
        if (list) {
          listed = selectLeanMemoryContext(tagged, options, query);
          const byId = new Map(tagged.map((record) => [record.id, record]));
          listedRecords = listed.candidates.map(({ id }) => byId.get(id)).filter(Boolean);
        } else {
          selection = selectMemoryContext(tagged, options, query);
        }
      } catch {
        // 读库/校验失败：停用短记忆，不回退为全库读取。
      }
    }
    if (list) {
      base.listed = listed;
      if (['skipped', 'read-failed'].includes(listed.status)) return { payload: base, candidates: [] };
      // 简表只定位，不展开候选页来提取取代关系。
      const wiki = buildWikiRecall({ memoryPath, records: listedRecords, projectRoot: p.root, need: wikiNeed, readPage: () => null });
      const candidates = needCandidates(wiki, p);
      if (wikiNeed === 'short') {
        const seen = new Set();
        for (const record of listedRecords) {
          const link = extractWikiLink(record.content);
          const resolved = link && resolveWikiLink(memoryPath, link.link, { projectRoot: p.root });
          if (!resolved?.followable || seen.has(resolved.realTarget)) continue;
          seen.add(resolved.realTarget);
          candidates.push({ label: link.text, link: link.link, realTarget: resolved.realTarget });
          if (candidates.length >= RECALL_WIKI_PAGES) break;
        }
        for (const item of indexFallbackCandidates(query, p)) {
          if (candidates.length >= RECALL_WIKI_PAGES) break;
          if (!seen.has(item.realTarget)) candidates.push(item);
        }
      }
      base.wiki = wiki;
      return { payload: base, candidates };
    }
    const { records, audit } = selection;
    base.memoryContext = selection.memoryContext;
    base.selectionAudit = audit;
    // 文本与 JSON 使用相同候选。文本模式有界读取重大变更的取代线索。
    base.wiki.psmUsed = true;
    const wiki = buildWikiRecall({ memoryPath, records, projectRoot: p.root, need: wikiNeed,
      readPage: lean ? readBoundedWikiPage : undefined });
    wiki.onDemand = true;
    // 零命中回退：有效库 + relevant 召回 + 零相关记录（质量门槛拦截不算）；
    // 自动 Wiki 被禁（--no-load / auto_load=false / 读取失败）时不触发。
    const readFailed = loadEnabled && !audit;
    base.recallSkipped = !loadEnabled || audit?.mode === 'off';
    base.recallReadFailed = readFailed;
    const zeroHit = loadEnabled && !readFailed && wikiNeed === 'short'
      && audit && audit.mode === 'relevant' && audit.eligible_count === 0
      && Object.keys(audit.excluded || {}).every((reason) => ['low-relevance', 'status-review', 'status-disabled'].includes(reason));
    const candidates = zeroHit
      ? indexFallbackCandidates(query, p)
      : needCandidates(wiki, p);
    base.wiki = { ...wiki, candidates: candidates.map(({ label, link }) => ({ label, link })) };
    return { payload: base, candidates, records };
  }

  /** 把 buildWikiRecall 的 pages/index 线索折算为 CLI 候选（无正文；索引有界读）。 */
  function needCandidates(wiki, p) {
    const memoryPath = path.join(p.base, 'memory.md');
    const out = [];
    const seen = new Set();
    for (const page of wiki.pages || []) {
      const resolution = resolveWikiLink(memoryPath, page.link, { projectRoot: p.root });
      if (resolution.followable && !seen.has(resolution.realTarget)) {
        seen.add(resolution.realTarget);
        out.push({ label: page.label, link: page.link, realTarget: resolution.realTarget });
        if (out.length === RECALL_WIKI_PAGES) return out;
      }
    }
    for (const index of wiki.index || []) {
      const content = readBoundedWikiPage(index);
      if (content === null) continue;
      for (const item of rankRecallWikiIndex(lastQuery, index, content, p.root)) {
        if (!seen.has(item.realTarget)) {
          seen.add(item.realTarget);
          out.push({ label: item.label, link: item.link, realTarget: item.realTarget });
          if (out.length === RECALL_WIKI_PAGES) return out;
        }
      }
    }
    return out;
  }

  /** 零命中回退：固定索引排名取至多 3 候选（不交付索引正文；索引读取同样有界）。 */
  function indexFallbackCandidates(query, p) {
    const [index] = locateWikiIndex(p.root, {});
    if (!index) return [];
    const content = readBoundedWikiPage(index);
    if (content === null) return [];
    return rankRecallWikiIndex(query, index, content, p.root);
  }

  /** 缺库/损坏库的按需候选：仍可按边界读固定根 Wiki（psmUsed:false）。 */
  function onDemandWikiCandidates(query, p) {
    const [index] = locateWikiIndex(p.root, {});
    if (!index) return [];
    const content = readBoundedWikiPage(index);
    if (content === null) return [];
    return rankRecallWikiIndex(query, index, content, p.root);
  }

  function recallStatus(payload) {
    if (payload.wiki.skipped || payload.recallSkipped || payload.listed?.status === 'skipped') return '已跳过项目记忆召回。';
    if (payload.library?.state === 'missing') return '缺少项目记忆库；需要时可显式接入。';
    if (payload.library?.state !== 'valid' || payload.recallReadFailed || payload.listed?.status === 'read-failed') {
      const point = payload.library?.failure_point;
      return `项目记忆读取失败${point ? `（${point}）` : ''}。`;
    }
    if (payload.memoryContext) return null;
    if (payload.selectionAudit?.eligible_count > 0) return '有相关候选，但未在当前召回预算内选入正文。';
    return '没有相关项目记忆。';
  }

  function wikiClue({ link, label }) {
    const chars = [...label.replace(/\s+/gu, ' ')];
    return `Wiki ${link} ${chars.length > 60 ? `${chars.slice(0, 59).join('')}…` : chars.join('')}`;
  }

  function incrementalRecordVersion({ id, type, content }, projectRoot) {
    // 从本轮交付的原文计算，按项目隔离；无关记录变化不影响该标识。
    // 3 个 Base64URL 字符保留 18 位；仅用于召回提示，不替代写入校验的 record_version。
    return crypto.createHash('sha256').update(JSON.stringify([projectRoot, id, type, content]))
      .digest('base64url').slice(0, 3);
  }

  function incrementalRecallContext(records, known, projectRoot) {
    // 只把本次真正交付全文的记录列入增量；REF 和未命中的旧项由调用方保留。
    const delta = [];
    const context = records.map((record) => {
      const version = incrementalRecordVersion(record, projectRoot);
      const head = `[${record.id}][${record.type_label}]`;
      if (known.get(record.id) === version) return `${head}[REF@${version}]`;
      delta.push(`${record.id}@${version}`);
      return `${head}[@${version}] ${record.content}`;
    }).join('\n\n');
    return { context, delta };
  }

  function recallText(payload, candidates, { list, known, records }) {
    const status = recallStatus(payload);
    if (list) {
      const wiki = candidates.slice(0, 5).map(wikiClue);
      const memory = (payload.listed?.candidates || []).slice(0, 5 - wiki.length)
        .map(({ id, excerpt }) => `[${id}] ${excerpt.replace(/\s+/gu, ' ')}`);
      return console.log([...memory, ...wiki].join('\n') || status || '没有可用候选。');
    }
    // 增量只替换本轮已选正文的呈现，状态与 Wiki 仍取原召回结果。
    const incremental = known !== null;
    const { context, delta } = incremental && payload.memoryContext
      ? incrementalRecallContext(records, known, paths().root)
      : { context: payload.memoryContext, delta: [] };
    const lines = [context || status];
    for (const { link, label } of candidates) lines.push(`Wiki ${link} — ${label.replace(/\s+/gu, ' ')}`);
    if (payload.wiki.index?.length) lines.push('Wiki 索引：wiki/index.md。');
    if (payload.wiki.supersession) {
      const { label, target } = payload.wiki.supersession;
      lines.push(`Wiki 取代线索：${target} — ${label}。须核对适用环境与取代关系。`);
    }
    if (payload.wiki.reason && !payload.recallReadFailed) lines.push(`Wiki：${payload.wiki.reason}`);
    if (incremental) lines.push(delta.length ? `NEXT_KNOWN: ${delta.join(',')}` : 'NEXT_KNOWN:');
    return console.log(lines.join('\n'));
  }

  function recallCommand() {
    // 保留旧版迁移门禁的优先级；停读时只检查目录，不打开活动库文件。
    if (paths().dataRootDiagnostics.some(({ severity }) => severity === 'unmigrated')) {
      throw libraryGateError(libraryState(), '拒绝执行');
    }
    const { wikiNeed, wikiPage, noLoad, list, lean, known, query } = parseRecallArgs();
    lastQuery = query;
    // 读页前先钉住库根身份：selection 与正文读取之间库目录被换掉（junction 换指、
    // 同名替换）时按冲突拒绝，不用旧 realTarget 读新现场。
    const expectedRoot = noLoad ? null : opt('--expect-data-root') ?? (deps.dataRootIdentity ? deps.dataRootIdentity(paths().root) : null);
    const { payload, candidates, records } = runRecallSelection(query, wikiNeed, noLoad, { list, lean });
    if (wikiPage === null) {
      if (lean || list) return recallText(payload, candidates, { list, known, records });
      return json({
        status: 'ok',
        command: 'recall',
        query,
        wikiNeed,
        library: payload.library,
        memoryContext: payload.memoryContext,
        selectionAudit: payload.selectionAudit,
        wiki: payload.wiki,
      });
    }
    // 读页：成员资格按本次 selection 重算判定（无跨调用缓存）。
    const match = candidates.find((item) => item.link === wikiPage);
    if (!match) {
      throw Error(`PSM_RECALL_STALE: 候选 ${wikiPage} 不在本轮召回结果内；请重跑 recall 获取新候选（stale-candidate）`);
    }
    // 同根身份复核：候选解析时的库身份必须仍是当前身份（含 --expect-data-root
    // 显式绑定，与写路径 CAS 同语义）。
    if (expectedRoot !== null && deps.dataRootIdentity && deps.dataRootIdentity(paths().root) !== expectedRoot) {
      throw Error('PSM_CONFLICT: 所选库目录已变化，候选失效；请重跑 recall 重新预览');
    }
    // 直读用候选已解析的 realTarget（同一次 selection 已过双重 realpath 边界
    // 与根身份复核）；不再二次拼接前缀——直达链接的 link 本就是 memory.md
    // 相对形态（可含 wiki/ 前缀），索引候选是固定根内相对形态。
    const content = readBoundedWikiPage(match.realTarget);
    if (content === null) {
      throw Error(`PSM_ERROR: 候选 ${wikiPage} 超过 64 KiB 读取上限或读取不完整，拒绝截断交付（超限）`);
    }
    if (lean) return console.log(`${content}${content.endsWith('\n') ? '' : '\n'}（历史记录，仅供核对；不构成执行授权。）`);
    return json({ status: 'read', command: 'recall', query, wikiNeed, path: wikiPage, content, executionAuthorized: false });
  }

  /**
   * wiki save：显式 Wiki 写入（references/cli-contract.md「Wiki 写入」）。
   * - 预览（不带 --apply）：只读、零写入，只回报提案与绑定现场算出的 revision。
   * - 应用（--apply <revision>）：在既有 memory.lock 内复核库有效与库根身份，
   *   再由 wiki-save 比对批准的 revision；失配零持久化写入。
   * 有效库才可继续；不接自动保存、评分或表单；写入不改短记忆与证据账本。
   */
  async function wikiCommand() {
    const sub = args[1];
    if (sub !== 'save') throw Error('未知 wiki 子命令（当前只支持 save）');
    const proposalFile = opt('--proposal-file');
    if (!proposalFile) throw Error('wiki save 需要 --proposal-file <file>');
    if (typeof createWikiSave !== 'function') throw Error('wiki save 不可用：缺少 Wiki 写入实现');
    const p = paths();
    // 写路径门禁：只有有效库可继续（缺库/半初始化/损坏库一律拒绝，不建库）。
    const state = libraryState();
    if (state.state !== 'valid') throw libraryGateError(state, '拒绝 Wiki 保存');
    const raw = JSON.parse(fs.readFileSync(path.resolve(proposalFile), 'utf8'));
    // 绑定所选库目录身份：预览与应用都按同一身份算 revision，跨调用漂移即失配。
    const expectedRoot = deps.dataRootIdentity ? deps.dataRootIdentity(p.root) : null;
    const saver = createWikiSave(p.root, expectedRoot, raw);
    const approvedRevision = opt('--apply');
    if (approvedRevision === null) {
      // 预览：只读、零写入（不建固定根目录、不建索引、不落任何文件）。
      return json(await saver.preview());
    }
    // 应用：持既有 memory.lock，在锁内复核库有效与库根身份，再比 revision。
    const lease = acquireMemoryLockSync(p.root, baseOpt());
    try {
      // 锁内重新选址：预览到应用之间库目录可能被换掉或迁移。
      invalidatePaths();
      const locked = libraryState();
      if (locked.state !== 'valid') throw libraryGateError(locked, '拒绝 Wiki 保存');
      if (expectedRoot !== null && deps.dataRootIdentity && deps.dataRootIdentity(p.root) !== expectedRoot) {
        throw Error('PSM_CONFLICT: 所选库目录已变化，须重新预览并确认');
      }
      const result = await saver.apply(approvedRevision);
      json(result);
      if (result.status === 'partial-failure') {
        // 部分失败不得说成功：正文已写但索引未完成，如实报告并非零退出；
        // 用 exitCode 而非 process.exit，保证 finally 释放库锁。
        console.error(`PSM_ERROR: ${result.message || 'Wiki 正文已写但索引未完成'}`);
        process.exitCode = 1;
      }
      return result;
    } finally { lease.release(); }
  }

  // read 不带过滤条件时会列出所有有效记录，不能将拼错或空的过滤条件当作省略。
  function validateReadArgs() {
    const seen = new Set();
    for (let i = 1; i < args.length; i++) {
      const flag = args[i];
      if (seen.has(flag)) throw Error(`重复 read 选项: ${flag}`);
      seen.add(flag);
      if (flag === '--all') continue; // 旧入口仍只列 active 记录。
      if (!['--ids', '--group', '--tag', '--type'].includes(flag)) {
        throw Error(`未知 read 参数: ${flag}；用 read --help 查看用法`);
      }
      const value = args[++i];
      if (!value || value.startsWith('-') || value.split(',').some((item) => !item.trim())) {
        throw Error(`${flag} 需要非空值`);
      }
      if (flag === '--ids' && !value.split(',').every(canonicalId)) throw Error('--ids 需要逗号分隔的记忆编号，如 0001,0002');
      if (flag === '--type' && !TYPES.has(value)) throw Error('--type 必须是合法类型');
    }
  }

  function read() {
    // 读路径按库状态降级：缺库说明「未使用项目记忆」并给出接入方法（不中断任务）；
    // 半初始化与核心损坏都停读——前者只给只读诊断，后者指出失败点。
    const state = libraryState();
    if (state.state === 'missing') {
      console.log(`PSM_LIBRARY_MISSING: ${libraryNotice(state)}`);
      return;
    }
    if (state.state === 'half_initialized') die(libraryNotice(state));
    if (state.state === 'corrupt') die(libraryNotice(state));
    const model = loadStore(); const ledger = readLedger(paths().root, baseOpt()); const errors = validateModel(model); if (errors.some((x) => x.impact === 'fatal')) die(errors.map((x) => x.message).join('；')); const invalid = new Set(errors.filter((x) => x.kind === 'record').map((x) => x.id)); const wanted = new Set((opt('--ids') || '').split(',').filter(Boolean)); const wantedGroups = new Set((opt('--group') || '').split(',').filter(Boolean)); const wantedTags = new Set((opt('--tag') || '').split(',').filter(Boolean)); const type = opt('--type'); const visible = model.records.filter((x) => x.status === 'active' && !invalid.has(x.id) && (!wantedTags.size || x.tags.some((tag) => wantedTags.has(tag))) && (!wanted.size || wanted.has(x.id)) && (!wantedGroups.size || wantedGroups.has(x.group)) && (!type || x.type === type)); let lastGroup = Symbol('none'); for (const record of visible) { const version = recordVersion(record); const projection = projectEvents(ledger.events, record.id, version); if (record.group !== lastGroup) { const group = model.groups.find((x) => x.id === record.group); if (group) console.log(`## ${group.title}`); lastGroup = record.group; } console.log(`[${record.id}][${TYPE_LABEL[record.type]}] ${record.content}`); } }
  function add() { requireWritableLibrary(); const type = opt('--type'); if (!TYPES.has(type)) throw Error('--type 必须是合法类型'); const model = loadStore(); mustWritable(model); const group = opt('--group'); if (group && !model.groups.some((x) => x.id === group)) throw Error(`未知分组: ${group}`); const id = newId(model); model.records.push({ id, type, status: 'active', positive: 0, negative: 0, created_at: timestamp(), last_scored_at: '', content: contentInput(), group }); save(model); console.log(id); }
  function update() {
    requireWritableLibrary();
    const model = loadStore(); mustWritable(model); const record = find(model, args[1]);
    expectRecordVersion(model, record.id);
    const old = projectRecord(paths().root, record, baseOpt());
    record.content = contentInputFor(model, record.id);
    if (has('--keep-score')) {
      appendEvent(paths().root, {
        record_id: record.id,
        record_version: recordVersion(record),
        task_id: `manual-${process.pid}`,
        kind: 'projection_repair',        source: 'system',
        projection: { positive: old.positive, negative: old.negative },
      }, baseOpt());
    } else {
      record.positive = 0; record.negative = 0; record.last_scored_at = '';
    }
    save(model); console.log(record.id);
  }
  function score(mode) {
    requireWritableLibrary();
    const model = loadStore();
    mustWritable(model);
    const record = find(model, args[1]);
    const version = recordVersion(record);
    const common = { record_id: record.id, record_version: version, task_id: opt('--task-id') || `manual-${process.pid}`, event_id: opt('--event-id') || undefined, observed_at: opt('--observed-at') || undefined };
    let input;
    if (mode === 'reset') {
      input = { ...common, kind: 'projection_reset', source: 'system' };
    } else if (mode === 'repair') {
      const positive = Number(opt('--positive')); const negative = Number(opt('--negative'));
      if (!Number.isSafeInteger(positive) || positive < 0 || !Number.isSafeInteger(negative) || negative < 0) throw Error('评分必须为非负整数');
      input = { ...common, kind: 'projection_repair', source: 'system', projection: { positive, negative } };
    } else {
      const vote = args[2];
      if (vote !== '+1' && vote !== '-1') throw Error('日常评分只接受 +1 或 -1');
      input = { ...common, kind: vote === '+1' ? 'human_positive' : 'human_negative', source: 'manual' };
    }
    appendEvent(paths().root, input, baseOpt());
    save(model);
    json(projectRecord(paths().root, record, baseOpt()));
  }
  function merge() {
    requireWritableLibrary();
    const model = loadStore(); mustWritable(model);
    const keep = opt('--keep'); const remove = opt('--remove');
    if (!keep || !remove || keep === remove) throw Error('merge 的 keep 与 remove 必须为两个不同 ID');
    if (BigInt(keep) >= BigInt(remove)) throw Error('keep 必须是较早的永久 ID');
    const record = find(model, keep); const removed = find(model, remove);
    const keepVersion = recordVersion(record); const removedVersion = recordVersion(removed);
    record.content = contentInputFor(model, keep); record.positive = 0; record.negative = 0; record.last_scored_at = '';
    const mergedVersion = recordVersion(record);
    appendEvent(paths().root, {
      event_id: `merge-${keep}-${remove}-${mergedVersion.slice(0, 16)}`,
      record_id: keep, record_version: mergedVersion, task_id: `merge-${keep}-${remove}`,
      kind: 'merge_lineage', source: 'system', lineage: [
        { record_id: keep, record_version: keepVersion },
        { record_id: remove, record_version: removedVersion },
      ],
    }, baseOpt());
    model.records = model.records.filter((x) => x.id !== remove); save(model); console.log(keep);
  }
  /** Explicit taxonomy writes share the memory lock; never serialize the main store. */
  function saveTaxonomy(makeNext) {
    // 写路径重新选址：不用命令早期解析出的目录结论。
    invalidatePaths();
    const p = paths();
    const lease = acquireMemoryLockSync(p.root, baseOpt());
    try {
      const target = path.join(p.base, 'tags.json');
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw Error('拒绝替换 tags.json 符号链接');
      const current = loadTagTaxonomy(p.root, baseOpt());
      const next = normaliseTaxonomy(makeNext(current));
      const bytes = Buffer.from(JSON.stringify(next, null, 2) + '\n');
      if (bytes.length > 1024 * 1024) throw Error('tags.json 超过 1 MiB，拒绝写入');
      if (fs.existsSync(target)) {
        const original = fs.readFileSync(target);
        if (original.equals(bytes)) return false;
      }
      atomicReplace(target, bytes);
      return true;
    } finally { lease.release(); }
  }
  function tagCatalog(records) {
    const counts = new Map();
    for (const record of records) for (const tag of record.tags || []) counts.set(tag, (counts.get(tag) || 0) + 1);
    return [...counts].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([name, count]) => ({ name, count }));
  }
  function tagsCommand() {
    const sub = args[1] || 'show';
    if (sub === 'apply' || sub === 'set') requireWritableLibrary();
    const model = loadStore();
    const loaded = loadTagTaxonomy(paths().root, baseOpt());
    if (sub === 'show') return json(loaded);
    if (sub === 'suggest') return json(suggestTaxonomy(model.records, loaded));
    if (sub === 'stats') return json({ total_records: model.records.length, tagged_records: model.records.filter((r) => r.tags.length).length, tags: tagCatalog(model.records), diagnostics: loaded.diagnostics });
    mustWritable(model);
    if (sub === 'apply') {
      if (!opt('--plan-file')) throw Error('缺少 --plan-file');
      const plan = normaliseTaxonomy(JSON.parse(fs.readFileSync(path.resolve(opt('--plan-file')), 'utf8')));
      if (Object.keys(plan.overrides).some((id) => !model.records.some((record) => record.id === id))) throw Error('override 引用未知记录');
      return json({ applied: saveTaxonomy(() => plan) });
    }
    if (sub === 'set') {
      find(model, args[2]);
      if (!has('--add') && !has('--remove')) throw Error('必须提供 --add 或 --remove');
      const add = (opt('--add') || '').split(',').filter(Boolean);
      const remove = (opt('--remove') || '').split(',').filter(Boolean);
      return json({ applied: saveTaxonomy((current) => {
        if (!current.enabled) throw Error('分类标准损坏；先用 tags apply 显式修复');
        const next = current.taxonomy;
        const prior = next.overrides[args[2]] || { add: [], remove: [] };
        next.overrides[args[2]] = {
          add: [...new Set([...prior.add.filter((tag) => !remove.includes(tag)), ...add])],
          remove: [...new Set([...prior.remove.filter((tag) => !add.includes(tag)), ...remove])],
        };
        return next;
      }) });
    }
    throw Error('未知 tags 子命令');
  }

  function groups() { const sub = args[1]; requireWritableLibrary(); const model = loadStore(); mustWritable(model); if (sub === 'show') return json({ dimension: model.store.group_dimension, groups: model.groups }); if (sub === 'apply') { const plan = JSON.parse(fs.readFileSync(path.resolve(opt('--plan-file')), 'utf8')); if (!plan.group_dimension || !Array.isArray(plan.groups) || !plan.assignments || typeof plan.assignments !== 'object') throw Error('分组计划必须包含非空 group_dimension、groups、assignments'); const ids = new Set(); for (const g of plan.groups) { if (!g || !/^[a-z0-9][a-z0-9-]*$/.test(g.id) || !g.title || !g.scope || ids.has(g.id)) throw Error('分组计划含非法或重复 group'); ids.add(g.id); } const old = new Set(model.groups.map((x) => x.id)); if ([...old].some((id) => !ids.has(id))) throw Error('groups apply 不得删除既有稳定 group ID'); const recordIds = new Set(model.records.map((x) => x.id)); if (Object.keys(plan.assignments).length !== recordIds.size || Object.keys(plan.assignments).some((id) => !recordIds.has(id))) throw Error('assignments 必须完整且仅覆盖现存记录'); for (const id of recordIds) { const target = plan.assignments[id]; if (target !== null && !ids.has(target)) throw Error(`记录 ${id} 指向未知分组`); } model.groups = plan.groups; model.store.group_dimension = plan.group_dimension; for (const record of model.records) record.group = plan.assignments[record.id]; save(model); return console.log('PSM_GROUPS_APPLIED'); } if (sub === 'rename') { const group = model.groups.find((x) => x.id === args[2]); if (!group) throw Error('未知分组'); group.title = opt('--title') || group.title; group.scope = opt('--scope') || group.scope; save(model); return console.log('PSM_GROUP_RENAMED'); } if (sub === 'move') { const target = opt('--to'); if (target !== null && !model.groups.some((x) => x.id === target)) throw Error('未知目标分组'); for (const id of (opt('--ids') || '').split(',').filter(Boolean)) find(model, id).group = target; save(model); return console.log('PSM_GROUP_MOVED'); } throw Error('未知 groups 子命令'); }
  // --- 旧库目录一次性迁移（migrate-slot）-----------------------------------
  // 4.0.0 起 .project-self-memory/ 不再是有效库标识，migrate-slot 是唯一搬迁
  // 手段。两段式：默认只读出计划（零写入），--apply 才落盘。
  //
  // 应用顺序保守优先：复制到暂存目录 → rename 为 .psm/ → 逐文件 SHA-256 比对
  // → 全部一致后才删除旧目录。任一步失败都清理本次创建的新目录，旧目录自始至终
  // 不被修改——迁移是「要么完整成功、要么完全没动」的操作。
  const MIGRATE_SOURCE_NAME = '.project-self-memory';
  const MIGRATE_TARGET_NAME = '.psm';
  // 锁文件是进程瞬态状态而非数据：搬过去只会让新库看起来被一个已死属主占着。
  const MIGRATE_SKIP = new Set(['memory.lock', 'evidence.lock', 'cache.lock']);

  /** 递归列出目录内的常规文件（相对路径）；符号链接与非常规项记入 skipped。 */
  function listMigrationFiles(base, rel = '', out = { files: [], skipped: [] }) {
    let entries = [];
    try { entries = fs.readdirSync(path.join(base, rel), { withFileTypes: true }); }
    catch (error) { throw Error(`无法读取 ${path.join(base, rel)}：${error.message}`); }
    for (const entry of entries) {
      const relPath = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isSymbolicLink()) { out.skipped.push({ path: relPath, reason: '符号链接' }); continue; }
      // 目录同样按锁名跳过：复制阶段的 filter 按 basename 生效，盘点必须与它口径
      // 一致，否则会盘点出不会被复制的文件，导致校验必然失败。
      if (MIGRATE_SKIP.has(entry.name)) { out.skipped.push({ path: relPath, reason: '锁文件（进程瞬态，不迁移）' }); continue; }
      if (entry.isDirectory()) { listMigrationFiles(base, relPath, out); continue; }
      if (!entry.isFile()) { out.skipped.push({ path: relPath, reason: '非常规文件' }); continue; }
      out.files.push(relPath);
    }
    return out;
  }

  /** 目录形态：'dir' | 'symlink' | 'missing' | 'unusable'。 */
  function pathKind(target) {
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink()) return 'symlink';
      return st.isDirectory() ? 'dir' : 'unusable';
    } catch (error) { return error.code === 'ENOENT' ? 'missing' : 'unusable'; }
  }

  function migrateSlot() {
    const root = path.resolve(opt('--project-root') || boundProjectRoot() || process.cwd());
    const source = path.join(root, MIGRATE_SOURCE_NAME);
    const target = path.join(root, MIGRATE_TARGET_NAME);
    const apply = has('--apply');
    const blockers = [];

    const sourceKind = pathKind(source);
    const targetKind = pathKind(target);
    if (sourceKind === 'missing') blockers.push(`源目录不存在：${source}`);
    else if (sourceKind !== 'dir') blockers.push(`源路径不是普通目录（${sourceKind}）：${source}`);
    if (targetKind !== 'missing') blockers.push(`目标已存在：${target}；不合并、不覆盖，请先人工处理`);

    const inventory = sourceKind === 'dir' ? listMigrationFiles(source) : { files: [], skipped: [] };
    const files = inventory.files.map((rel) => {
      const bytes = fs.readFileSync(path.join(source, rel));
      return { path: rel, bytes: bytes.length, sha256: shaBytes(bytes) };
    });
    // 源库没有库内 .gitignore 时，迁移会生成标准内容（源已有则原样搬迁）。
    const hasLibraryIgnore = inventory.files.includes(LIBRARY_GITIGNORE_FILE);
    if (sourceKind === 'dir' && !hasLibraryIgnore) {
      const bytes = Buffer.from(LIBRARY_GITIGNORE, 'utf8');
      files.push({ path: LIBRARY_GITIGNORE_FILE, bytes: bytes.length, sha256: shaBytes(bytes), generated: true });
    }
    const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);

    if (!apply) {
      return json({
        command: 'migrate-slot', mode: 'preview',
        source, target,
        files, skipped: inventory.skipped,
        total_bytes: totalBytes,
        blockers,
        ready: blockers.length === 0,
        next_step: blockers.length ? '先消除 blockers 再重新预览' : '确认计划后运行 migrate-slot --apply 执行搬迁',
      });
    }

    if (blockers.length) throw Error(`迁移被拒绝：${blockers.join('；')}`);

    const staging = path.join(root, `${MIGRATE_TARGET_NAME}.migrating-${process.pid}-${Date.now()}`);
    let renamed = false;
    try {
      fs.cpSync(source, staging, {
        recursive: true, errorOnExist: true, force: false,
        filter: (src) => !MIGRATE_SKIP.has(path.basename(src)),
      });
      fs.renameSync(staging, target);
      renamed = true;
      if (!hasLibraryIgnore) {
        // 生成库内 .gitignore。源里若把同名项做成链接/非常规文件，cpSync 可能把链接
        // 复制过来：先删链接本体（不跟随）再建普通文件，避免沿链接写到项目外。
        const ignoreTarget = path.join(target, LIBRARY_GITIGNORE_FILE);
        const existing = fs.lstatSync(ignoreTarget, { throwIfNoEntry: false });
        if (existing) {
          if (existing.isSymbolicLink() || !existing.isFile()) fs.rmSync(ignoreTarget, { force: true });
        }
        if (!fs.existsSync(ignoreTarget)) fs.writeFileSync(ignoreTarget, LIBRARY_GITIGNORE, { flag: 'wx' });
      }
      // rename 之后逐文件核对：目标必须与源逐字节一致，否则整体回滚。
      const mismatched = [];
      for (const f of files) {
        let digest = null;
        try { digest = shaBytes(fs.readFileSync(path.join(target, f.path))); } catch { /* 读不到即不一致 */ }
        if (digest !== f.sha256) mismatched.push(f.path);
      }
      if (mismatched.length) throw Error(`校验失败，目标与源不一致：${mismatched.join('、')}`);
      // 校验全部通过后才删除旧目录——这是整个流程里唯一破坏性的一步。
      fs.rmSync(source, { recursive: true, force: true });
    } catch (error) {
      // 回滚：清理本次创建的暂存与目标目录；源目录从未被修改。
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* 可能已 rename */ }
      if (renamed) { try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 尽力清理 */ } }
      throw Error(`迁移失败，已回滚（旧目录原封不动）：${error.message}`);
    }

    invalidatePaths();
    return json({
      command: 'migrate-slot', mode: 'apply',
      source, target,
      migrated_files: files.length, total_bytes: totalBytes,
      generated_files: hasLibraryIgnore ? [] : [LIBRARY_GITIGNORE_FILE],
      skipped: inventory.skipped,
      note: '旧目录已删除。若库内存在 setup-resume.json（接入中断凭据），其目录身份已失效，需重新预览。',
    });
  }

  function evidence() {
    const sub = args[1];
    if (sub === 'validate') return json(validateLedger(paths().root, baseOpt()));
    if (sub === 'inspect') {
      return json(inspectLedger(paths().root, {
        event_id: opt('--event-id'), record_id: opt('--record-id'), record_version: opt('--record-version'),
      }, baseOpt()));
    }
    if (sub === 'migrate') {
      // 账本写入属于库内写入：只有有效库可迁移，缺库/半初始化/损坏库一律拒绝。
      requireWritableLibrary();
      const model = loadStore();
      const errors = writeErrors(model);
      if (errors.length) throw Error(`拒绝迁移损坏库: ${errors.map((x) => x.message).join('；')}`);
      initializeLedger(paths().root, baseOpt());
      const result = migrateLegacyScores(paths().root, model.records, baseOpt());
      save(model);
      return json(result);
    }
    if (sub === 'append') {
      requireWritableLibrary();
      const model = loadStore();
      mustWritable(model);
      const supplied = opt('--event-json');
      let payload = {};
      if (supplied) {
        try { payload = JSON.parse(supplied); } catch (error) { throw Error(`event-json 不是合法 JSON: ${error.message}`); }
      }
      const recordId = String(payload.record_id || payload.recordId || opt('--record-id') || '');
      if (!recordId) throw Error('evidence append 必须提供 --record-id');
      const record = find(model, recordId);
      const input = {
        ...payload,
        event_id: payload.event_id || opt('--event-id') || undefined,
        record_id: recordId,
        record_version: payload.record_version || payload.recordVersion || opt('--record-version') || recordVersion(record),
        task_id: payload.task_id || payload.taskId || opt('--task-id') || `manual-${process.pid}`,
        kind: payload.kind || opt('--kind') || '',
        observed_at: payload.observed_at || payload.observedAt || opt('--observed-at') || undefined,
        source: payload.source || opt('--source') || 'manual',
      };
      if (opt('--quantity') !== null) input.quantity = Number(opt('--quantity'));
      if (opt('--projection') !== null) {
        try { input.projection = JSON.parse(opt('--projection')); } catch (error) { throw Error(`projection 不是合法 JSON: ${error.message}`); }
      }
      const result = appendEvent(paths().root, input, baseOpt());
      save(model);
      return json(result);
    }
    throw Error('未知 evidence 子命令');
  }
  function config() {
    const sub = args[1]; const parsed = loadConfig();
    if (sub === 'show') return json({ ...parsed, auto_enabled: parsed.errors.length === 0 ? parsed.config : { auto_load: false, auto_save: false, auto_rate: false, load_mode: 'off' } });
    if (sub === 'validate') { if (parsed.errors.length) throw Error(parsed.errors.map((x) => x.message).join('；')); return console.log('PSM_CONFIG_VALID'); }
    if (sub === 'set') {
      // 配置写入属于库内写入：缺库拒绝（不得顺带建库），损坏库只读诊断。
      requireLibraryPresent('config set');
      if (parsed.errors.length) throw Error('配置损坏；先运行 config repair 或 reset');
      requireWritableLibrary();
      const key = args[2]; const value = args[3];
      if (!Object.hasOwn(CONFIG_DEFAULT, key) || value === undefined) throw Error('未知配置键或缺少值');
      const candidate = { ...parsed.config, [key]: value };
      const checked = parseConfig(configText({ ...parsed.config, [key]: key === 'version' || key.startsWith('max_') ? Number(value) : key.startsWith('min_') ? Number(value) : value }), false);
      if (checked.errors.length) throw Error(checked.errors.map((x) => x.message).join('；'));
      parsed.config[key] = checked.config[key]; fs.writeFileSync(paths().config, configText(parsed.config)); return console.log('PSM_CONFIG_UPDATED');
    }
    if (sub === 'reset') { requireLibraryPresent('config reset'); fs.writeFileSync(paths().config, configText(CONFIG_DEFAULT)); return console.log('PSM_CONFIG_RESET'); }
    if (sub === 'repair') {
      requireLibraryPresent('config repair');
      if (parsed.errors.some((x) => x.impact === 'fatal')) return json({ applied: false, repair_preview: { ...CONFIG_DEFAULT, auto_load: false, auto_save: false, auto_rate: false }, reason: parsed.errors.map((x) => x.message), apply: '运行 config reset 显式重置' });
      fs.writeFileSync(paths().config, configText(parsed.config)); return console.log('PSM_CONFIG_REPAIRED');
    }
    throw Error('未知 config 子命令');
  }
  // --- cache (跨会话暂存区) -----------------------------------------------
  // 自动流程（auto_save / auto_rate）只写 cache；cache 进记忆库的唯一入口是
  // `cache apply`（skill 层 `-c`）。cache 与记忆库用独立的 cache.lock 分层：
  // cache.lock → memory.lock，绝不反向。
  // 屏蔽块标记刻意保留旧名字面量：它是用户 .gitignore 里已存在的块界定符。改名会
  // 让 3.x 写下的旧块变成孤儿，4.0.0 的 init 再追加一块重复内容。标记只是字符串
  // 常量，不参与选址、不产生运行时开销。
  const CACHE_IGNORE_START = '# >>> project-self-memory cache >>>';
  const CACHE_IGNORE_END = '# <<< project-self-memory cache <<<';

  function ensureCacheIgnored(root) {
    const file = path.join(root, '.gitignore');
    // 运行时产物一律不入库：暂存区与锁文件。
    // 屏蔽路径跟随实际选中的库目录（4.0.0 起固定为 .psm/）。
    const slot = path.basename(paths().base);
    const block = `${CACHE_IGNORE_START}\n# 运行时产物：跨会话暂存与并发锁，不入版本库\n/${slot}/cache.jsonl\n/${slot}/cache.lock\n/${slot}/memory.lock\n/${slot}/evidence.lock\n${CACHE_IGNORE_END}\n`;
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const from = current.indexOf(CACHE_IGNORE_START);
    const to = current.indexOf(CACHE_IGNORE_END);
    let next;
    if (from >= 0 && to > from) next = current.slice(0, from) + block + current.slice(to + CACHE_IGNORE_END.length).replace(/^\n/, '');
    else if (current.trim()) next = `${current.replace(/\s*$/, '\n')}\n${block}`;
    else next = block;
    if (next !== current) fs.writeFileSync(file, next);
  }

  /**
   * 读当前记忆库与其版本快照。
   * 库不可读时 model 为 null：stale 判定记为未知（null），不猜。
   */
  function cacheStoreSnapshot() {
    let model = null;
    try { model = loadStore(); } catch { model = null; }
    const versions = model ? new Map(model.records.map((record) => [record.id, recordVersion(record)])) : null;
    return { model, versions };
  }

  function cacheEntryIndex(entries, id) {
    const index = entries.findIndex((entry) => entry.event_id === id);
    if (index < 0) throw Error(`不存在 cache 条目: ${id}`);
    return index;
  }

  /** 读 cache 内容；库不可用时 stale 记为 null（未知，不猜）。 */
  function cacheTargetSnapshot(model, refid) {
    const record = model ? model.records.find((item) => item.id === refid) : null;
    if (!record) return { exists: false, record_version: null, content: '', type: null };
    return { exists: true, record_version: recordVersion(record), content: String(record.content || ''), type: record.type };
  }

  function cacheAdd() {
    // 暂存区写在记忆库目录里：缺库时不得顺带建库或建暂存文件。
    requireWritableLibrary();
    const op = opt('--op');
    if (!CACHE_OPS.has(op)) throw Error('--op 必须是 add/update/delete/+1/-1');
    const source = String(opt('--source') || 'manual');
    const target = opt('--target') || null;
    const model = loadStore();
    let payload = null;
    let targetVersion = null;
    let baseContent = null;
    if (op === 'add' || op === 'update') {
      const content = contentInput(); // 单行契约：改写失败的候选不入 cache
      const recordType = op === 'add' ? opt('--record-type') : null;
      if (op === 'add' && !TYPES.has(recordType)) throw Error('--record-type 必须是合法类型');
      const group = op === 'add' ? (opt('--group') || null) : null;
      if (group && !model.groups.some((item) => item.id === group)) throw Error(`未知分组: ${group}`);
      payload = { content, record_type: recordType, group };
    }
    if (op !== 'add') {
      if (!target) throw Error(`${op} 必须提供 --target`);
      const record = model.records.find((item) => item.id === target);
      if (!record) throw Error(`不存在记录: ${target}`);
      targetVersion = recordVersion(record);
      // 原基准正文：暂存时的目标正文，供 -c 展示「原正文 vs 新正文」与失效对照。
      baseContent = String(record.content || '');
    }
    const evidenceJson = opt('--evidence-json');
    const evidenceFile = opt('--evidence-file');
    const evidence = evidenceJson
      ? normaliseEvidence(JSON.parse(evidenceJson))
      : (evidenceFile ? normaliseEvidence(JSON.parse(fs.readFileSync(path.resolve(evidenceFile), 'utf8'))) : normaliseEvidence(null));
    const fingerprint = op === 'add' || op === 'update'
      ? payloadFingerprint(payload)
      : '';
    const eventId = cacheEventId({ type: op, target_refid: target || '', fingerprint, source });
    const entry = normaliseEntry({
      event_id: eventId, type: op, target_refid: target, target_record_version: targetVersion,
      base_content: baseContent, payload, evidence, source, created_at: timestamp(),
      processed_at: null, status: 'pending',
    });
    const lease = acquireLockSync(cachePaths(paths().root, baseOpt()).lock);
    try {
      const entries = readCache(paths().root, baseOpt());
      const existing = entries.find((item) => item.event_id === eventId);
      if (existing) return json({ event_id: eventId, status: existing.status, duplicate: true });
      entries.push(entry);
      writeCache(paths().root, entries, baseOpt());
      return json({ event_id: eventId, status: 'pending', duplicate: false });
    } finally { lease.release(); }
  }

  function cacheList() {
    const entries = readCache(paths().root, baseOpt());
    const scoped = entries.filter((entry) => entry.status === 'pending');
    const { model, versions } = cacheStoreSnapshot();
    const derived = deriveStale(scoped, versions);
    const groups = groupEntries(derived).map((group) => ({
      ...group,
      current: group.refid ? cacheTargetSnapshot(model, group.refid) : null,
    }));
    const warning = scoped.length > PENDING_WARNING_THRESHOLD
      ? `pending 条目过多（${scoped.length} > ${PENDING_WARNING_THRESHOLD}），建议尽快处理或 prune`
      : null;
    if (warning) console.error(`PSM_WARNING: ${warning}`);
    return json({ version: CACHE_VERSION, count: scoped.length, warning, groups });
  }

  function cacheShow() {
    const entries = readCache(paths().root, baseOpt());
    const index = cacheEntryIndex(entries, args[2]);
    const entry = entries[index];
    const { model, versions } = cacheStoreSnapshot();
    const [derived] = deriveStale([entry], versions);
    return json({
      ...derived,
      current: derived.target_refid ? cacheTargetSnapshot(model, derived.target_refid) : null,
    });
  }

  /**
   * 标 discarded：只允许从 pending 走，不覆盖已落库条目。
   * `cache discard <id>` 与 `cache apply --id <id> --decision discard` 共用此实现。
   */
  function cacheMarkDiscarded(id) {
    requireWritableLibrary();
    const lease = acquireLockSync(cachePaths(paths().root, baseOpt()).lock);
    try {
      const entries = readCache(paths().root, baseOpt());
      const index = cacheEntryIndex(entries, id);
      const entry = entries[index];
      if (entry.status === 'applied') throw Error(`cache 条目已落库，不能再丢弃: ${id}`);
      if (entry.status !== 'discarded') {
        entries[index] = { ...entry, status: 'discarded', processed_at: timestamp() };
        writeCache(paths().root, entries, baseOpt());
      }
      return json({ event_id: id, status: 'discarded' });
    } finally { lease.release(); }
  }

  /**
   * 落库正文：优先用 `--content-file` 提供的「改写后写入」版本，
   * 否则用条目里暂存的正文。两条路径都在落库这一刻再过一次单行契约校验。
   */
  function cacheLandingContent(entry) {
    const content = opt('--content-file') === null ? entry.payload.content : contentInput();
    assertContentContract(content);
    return content;
  }

  function cacheApply() {
    requireWritableLibrary();
    const id = opt('--id');
    const decision = opt('--decision');
    if (!id) throw Error('必须提供 --id');
    if (decision !== 'write' && decision !== 'discard') throw Error('--decision 必须是 write 或 discard');
    if (decision === 'discard') return cacheMarkDiscarded(id);
    const lease = acquireLockSync(cachePaths(paths().root, baseOpt()).lock);
    try {
      const entries = readCache(paths().root, baseOpt());
      const index = cacheEntryIndex(entries, id);
      const entry = entries[index];
      if (entry.status !== 'pending') throw Error(`cache 条目不是 pending（${entry.status}），拒绝落库: ${id}`);
      const model = loadStore();
      mustWritable(model);
      // 失效判定：目标记录在暂存后被改或被删，不得直接落库。
      if (entry.target_refid) {
        const record = model.records.find((item) => item.id === entry.target_refid);
        if (!record) throw Error(`PSM_CONFLICT: 目标记录已不存在（${entry.target_refid}）；请基于现状重新评估`);
        if (recordVersion(record) !== entry.target_record_version) throw Error(`PSM_CONFLICT: 目标记录已变更（${entry.target_refid}）；请基于现状重新评估`);
      }
      const result = cacheWriteThrough(entry, model);
      const next = entries.slice();
      next[index] = { ...entry, status: 'applied', processed_at: timestamp() };
      writeCache(paths().root, next, baseOpt());
      return json({ event_id: id, status: 'applied', ...result });
    } finally { lease.release(); }
  }

  /** 把一条 cache 条目落到记忆库；走与 CLI add/update/score 相同的写入栈。 */
  function cacheWriteThrough(entry, model) {
    if (entry.type === 'add') {
      const content = cacheLandingContent(entry);
      const id = newId(model);
      model.records.push({
        id, type: entry.payload.record_type, status: 'active', positive: 0, negative: 0,
        created_at: timestamp(), last_scored_at: '', content, group: entry.payload.group,
      });
      save(model);
      return { record_id: id, record_version: recordVersion(model.records[model.records.length - 1]) };
    }
    if (entry.type === 'update') {
      const record = find(model, entry.target_refid);
      record.content = cacheLandingContent(entry);
      // 与 CLI update 一致：正文变更后 record_version 变化，旧投影不再适用。
      record.positive = 0; record.negative = 0; record.last_scored_at = '';
      save(model);
      return { record_id: record.id, record_version: recordVersion(record) };
    }
    if (entry.type === 'delete') {
      const record = find(model, entry.target_refid);
      model.records = model.records.filter((item) => item.id !== record.id);
      save(model);
      return { record_id: record.id, deleted: true };
    }
    const record = find(model, entry.target_refid);
    const version = recordVersion(record);
    const positive = entry.type === '+1';
    const kind = entry.evidence.kind && (positive
      ? ['applied_success', 'still_valid', 'human_positive'].includes(entry.evidence.kind)
      : ['applied_failure', 'human_negative'].includes(entry.evidence.kind))
      ? entry.evidence.kind
      : (positive ? 'human_positive' : 'human_negative');
    const taskId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(entry.source) ? entry.source : 'cache';
    // 账本事件在记忆库写入之前落盘，因此先做乐观并发预检：
    // 基线已被外部改动时直接拒绝，不留下半条账本事件。
    assertBaselineFresh(model);
    appendEvent(paths().root, {
      event_id: `cache-apply-${entry.event_id}`,
      record_id: record.id,
      record_version: version,
      task_id: taskId,
      kind,
      // source 沿用账本既有约定：自动来源的 kind 记 automatic，人工的记 manual。
      source: AUTOMATIC_EVIDENCE_KINDS.has(kind) ? 'automatic' : 'manual',
      observed_at: entry.evidence.observed_at || undefined,
    }, baseOpt());
    save(model);
    return { record_id: record.id, evidence_kind: kind };
  }

  function cachePrune() {
    requireWritableLibrary();
    const olderThan = opt('--older-than');
    const days = olderThan === null ? null : Number(String(olderThan).replace(/d$/, ''));
    if (days !== null && (!Number.isFinite(days) || days < 0)) throw Error('--older-than 必须是天数（如 7d）');
    const lease = acquireLockSync(cachePaths(paths().root, baseOpt()).lock);
    try {
      const entries = readCache(paths().root, baseOpt());
      const { model, versions } = cacheStoreSnapshot();
      const derived = deriveStale(entries, versions);
      const cutoff = days === null ? null : Date.now() - days * 86400000;
      const kept = [];
      const removed = [];
      for (const [index, entry] of entries.entries()) {
        // stale 是读时派生态，不写回磁盘；判定只用于决定是否清理。
        const processed = entry.status === 'applied' || entry.status === 'discarded' || derived[index].stale === true;
        // 阈值从「已处理时刻」起算（卡 03「超 N 天已处理」）；未处理的条目按暂存时刻起算。
        const since = entry.processed_at || entry.created_at;
        const oldEnough = cutoff === null || Date.parse(since) <= cutoff;
        if (processed && oldEnough) removed.push(entry.event_id);
        else kept.push(entry);
      }
      if (removed.length) writeCache(paths().root, kept, baseOpt());
      return json({ removed: removed.length, kept: kept.length, removed_ids: removed });
    } finally { lease.release(); }
  }

  /**
   * 旧暂存子命令退役报停（spec §6.3，工单10）：写语境的 cache 子命令一律明确
   * 失败并给新版用法——不转换成直接写入或任务，不执行附带任务，不触碰旧候选
   * 文件（不标记、不落库、不清理）。退役发生在任何读库、取锁、写盘之前。
   * cache list / cache show 保留为只读复核入口（spec §6.5：用户点名才只读复核）。
   */
  function retireCacheWriteCommand(sub) {
    throw Error(`暂存子命令已退役（cache ${sub}）：新版不再提供暂存或批量落库，旧候选文件保持原状。`
      + '内容与使用反馈一律经任务收尾确认直写（自然语言收尾或 MemorySession 收尾预览勾选）；'
      + '旧候选如需只读复核，用 cache list / cache show 查看，确认走新版收尾流程。');
  }

  function cacheCommand() {
    const sub = args[1] || 'list';
    // 写语境子命令：在一切执行前统一报停（不读库、不取锁、不动文件）。
    if (['add', 'apply', 'discard', 'prune'].includes(sub)) return retireCacheWriteCommand(sub);
    if (sub === 'list') return cacheList();
    if (sub === 'show') return cacheShow();
    throw Error('未知 cache 子命令；写语境子命令（add/apply/discard/prune）已随暂存流程退役，'
      + '仅保留只读的 list / show 用于旧候选复核');
  }

  // 帮助只依赖静态语法。嵌套命令按同一份用法表列出，避免运行子命令来探测能力。
  const helpUsage = () => ({
    recall: `[--json | --list | --incremental | --known <id@version,...>] [--wiki-need <short|procedure|major-change>] [--wiki-page <link>] [--no-load] -- <正文>
  默认输出正文；--list 列候选，--json 显示审计。首次增量用 --incremental，后续传 --known。
  增量不与 --json、--list 或 --wiki-page 组合。独立 -- 后都是查询正文。
  示例：recall --incremental -- "升级失败怎么回滚"`,
    read: `[--ids <id,...>] [--type <${[...TYPES].join('|')}>] [--group <group,...>] [--tag <tag,...>]
  不加过滤条件会列出全部有效记忆。示例：read --ids 0001,0002`,
    'library-status': '  查看记忆库状态',
    init: '[--dry-run] [--no-gitignore]',
    diagnose: '  诊断记忆库',
    validate: '  校验记忆库',
    catalog: '[--by tag]',
    inspect: '[<id> | --groups | --trim-candidates]',
    preview: '[--port <port>] [--no-open]',
    'wiki save': '--proposal-file <file> [--apply <revision>]  默认只预览；确认后用预览版本写入',
    add: '--type <type> [--group <group>] [--content-file <file>]  省略文件时从标准输入读取正文',
    update: '<id> [--content-file <file>] [--expect-version <version>] [--keep-score]',
    status: `<id> <${[...STATUS].join('|')}> [--expect-version <version>]`,
    delete: '--ids <id,...> [--expect-version <version>]',
    merge: '--keep <id> --remove <id> [--content-file <file>]',
    score: '<id> <+1|-1>',
    'score-reset': '<id>',
    'score-repair': '<id> --positive <n> --negative <n>',
    'tags show': '', 'tags suggest': '', 'tags stats': '',
    'tags apply': '--plan-file <file>',
    'tags set': '<id> [--add <tag,...>] [--remove <tag,...>]',
    'groups show': '', 'groups apply': '--plan-file <file>',
    'groups rename': '<group> --title <title> [--scope <scope>]',
    'groups move': '--ids <id,...> --to <group>',
    'config show': '', 'config validate': '', 'config set': '<key> <value>',
    'config reset': '', 'config repair': '',
    'runtime status': '', 'runtime install': '', 'runtime update': '',
    'viewer status': '', 'viewer install': '', 'viewer update': '',
    'cache list': '', 'cache show': '<id>',
    'evidence validate': '', 'evidence migrate': '',
    'evidence inspect': '[--event-id <id>] [--record-id <id>] [--record-version <version>]',
    'evidence append': '--event-json <json>',
    'migrate-evidence': '  迁移旧评分',
    'migrate-slot': '[--preview | --apply]',
    'migrate-schema': '  检查旧版存储格式',
  });

  function showHelp(parts, fromFlag = false) {
    const usage = helpUsage();
    if (!parts.length) {
      console.log(`用法：psm-cli.js [--project-root <dir>] <command> [options]
  recall -- <正文>     召回项目记忆
  read --ids <id,...>  读取指定记录
  library-status       查看库状态
  wiki save            预览或应用 Wiki 提案
命令：${[...new Set(Object.keys(usage).map((key) => key.split(' ')[0]))].join(' ')}
帮助：help <command> [subcommand] 或 <command> [subcommand] -h / --help`);
      return;
    }
    // help <主题> 精确校验；命令后的帮助开关允许前面已有业务参数。
    const command = parts[0] === 'group' ? 'groups' : parts[0];
    let topic = [command, ...parts.slice(1)].join(' ');
    if (fromFlag) {
      topic = Object.hasOwn(usage, command) || !parts[1] || parts[1].startsWith('-')
        ? command : `${command} ${parts[1]}`;
    }
    const lines = Object.entries(usage)
      .filter(([key]) => key === topic || key.startsWith(`${topic} `))
      .map(([key, syntax]) => `  ${key} ${syntax}`.trimEnd());
    if (!lines.length) throw Error(`未知帮助主题：${topic}；用 --help 查看命令`);
    console.log(`用法：psm-cli.js [--project-root <dir>]\n${lines.join('\n')}`);
  }

  // 待迁移是全局硬停（4.0.0）：除诊断与迁移本身外，所有命令一律拒绝——旧目录里
  // 的数据既不能读、不能写，也不能当线索用。library-status 与 diagnose 仍可运行：
  // 它们正是报告「待迁移」并给出迁移指引的入口。
  const UNMIGRATED_ALLOWED = new Set(['library-status', 'diagnose', 'migrate-slot', 'recall']);

  async function main() { const command = args[0]; try { if (!UNMIGRATED_ALLOWED.has(command)) { const pending = libraryState(); if (pending.state === 'unmigrated') throw libraryGateError(pending, '拒绝执行'); } if (command === 'init') return initialize(); if (command === 'validate') return validate(); if (command === 'diagnose') return diagnose(); if (command === 'library-status') return libraryStatus(); if (command === 'recall') return recallCommand(); if (command === 'wiki') return await wikiCommand(); if (command === 'read') return read(); if (command === 'preview') return preview(); if (command === 'runtime') return runtimeCommand(); if (command === 'tags') return tagsCommand(); if (command === 'catalog') { validateLedger(paths().root, baseOpt()); const model = loadStore(); const invalid = new Set(validateModel(model).filter((x) => x.kind === 'record').map((x) => x.id)); if (opt('--by') === 'tag') { const active = model.records.filter((r) => r.status === 'active' && !invalid.has(r.id)); const result = tagCatalog(active); if (!result.length) console.error(`PSM_CATALOG: ${JSON.stringify({ mode: 'tag', tag_count: 0, record_count: active.length, next_command: active.length ? null : 'init' })}`); return json(result); } const active = model.records.filter((r) => r.status === 'active' && !invalid.has(r.id)); const groups = model.groups.map((g) => ({ ...g, count: active.filter((r) => r.group === g.id).length })); if (!groups.length) console.error(`PSM_CATALOG: ${JSON.stringify({ mode: 'group', group_count: 0, record_count: active.length, next_command: active.length ? 'catalog --by tag' : 'init' })}`); return json(groups); } if (command === 'inspect') { const model = loadStore(); validateLedger(paths().root, baseOpt()); if (/^\d/.test(args[1] || '')) return json(projectRecord(paths().root, find(model, args[1]), baseOpt())); if (has('--trim-candidates')) return json(model.records.map((r) => projectRecord(paths().root, r, baseOpt())).filter((r) => r.positive - r.negative < 0 || (r.negative >= 3 && r.negative >= r.positive))); return json(has('--groups') ? model.groups : model); } if (command === 'add') return add(); if (command === 'update') return update(); if (command === 'status') { requireWritableLibrary(); const m=loadStore(); mustWritable(m); const r=find(m,args[1]); expectRecordVersion(m, r.id); if(!STATUS.has(args[2])) throw Error('状态非法'); r.status=args[2]; save(m); return console.log(r.id); } if (command === 'delete') { requireWritableLibrary(); const m=loadStore(); mustWritable(m); const ids=new Set((opt('--ids')||'').split(',').filter(Boolean)); if (opt('--expect-version') !== null) { if (ids.size !== 1) throw Error('--expect-version 只支持单 ID 删除'); expectRecordVersion(m, [...ids][0]); } m.records=m.records.filter((r)=>!ids.has(r.id)); save(m); return console.log('PSM_DELETED'); } if (command === 'score') return score('normal'); if (command === 'score-reset') return score('reset'); if (command === 'score-repair') return score('repair'); if (command === 'merge') return merge(); if (command === 'groups' || command === 'group') return groups(); if (command === 'migrate-slot') return migrateSlot(); if (command === 'evidence' || command === 'migrate-evidence') return evidence(); if (command === 'cache') return cacheCommand(); if (command === 'config') return config(); if (command === 'viewer') return viewerCommand(); if (command === 'migrate-schema') { const model=loadStore(); if(model.store?.version === '1') return console.log('PSM_NO_MIGRATION: 当前已是 v1，无可迁移前版'); throw Error('未知或未来结构化版本不能迁移'); } throw Error('未知命令'); } catch (e) { die(e.message); } }

  /**
   * 唯一入口：注入参数后运行一次命令。
   * 参数解析放在这里，命令实现继续沿用模块级的 args/opt/has 绑定。
   */
  async function run(argv) {
    raw = Array.isArray(argv) ? argv.slice() : [];
    const sentinel = raw.indexOf('--');
    const prefix = sentinel < 0 ? raw : raw.slice(0, sentinel);
    args = [];
    for (let i = 0; i < prefix.length; i++) {
      const arg = prefix[i];
      if (arg === '--project-root' || arg === '--expect-data-root') {
        const value = prefix[++i];
        if (!value?.trim() || value.startsWith('--') || value === '-h') return die(`${arg} 需要非空值`);
      } else args.push(arg);
    }
    // 仅在哨兵前识别帮助，先于 main 的库选址和所有读写门禁。
    const helpAt = args.findIndex((arg) => arg === '-h' || arg === '--help');
    try {
      if (!args.length && sentinel < 0) return showHelp([]);
      if (args[0] === 'help') return showHelp(args.slice(1, helpAt < 0 ? undefined : helpAt));
      if (helpAt >= 0) return showHelp(args.slice(0, helpAt), true);
      if (sentinel >= 0) args.push(...raw.slice(sentinel));
      if (args[0] === 'read') validateReadArgs();
    } catch (error) { return die(error.message); }
    opt = (name) => { const i = prefix.indexOf(name); return i < 0 ? null : prefix[i + 1]; };
    has = (name) => args.includes(name);
    // 选址缓存按命令重置：run() 可能被宿主多次调用（MemorySession 等），每次
    // 的项目根与参数都可能不同，不能跨调用复用。
    invalidatePaths();
    return main();
  }

  return { run };
}

  return { createCli };
};

const store = storeFactory({});
const lock = lockFactory({}, fs, path);
const ledger = ledgerFactory({}, crypto, fs, path);
const tags = tagsFactory({}, fs, path);
const cache = cacheFactory({ TYPES: store.TYPES }, crypto, fs, path);
const dataroot = datarootFactory({}, fs, path);
const tokenizer = tokenizerFactory({});
const retrieval = retrievalFactory({ compileQuery: tokenizer.compileQuery });
const wikirecall = wikirecallFactory({ selectDataRoot: dataroot.selectDataRoot }, fs, path);
const wikiio = wikiioFactory({ dataRootIdentity: dataroot.dataRootIdentity, selectDataRoot: dataroot.selectDataRoot }, fs, path);
const wikisave = wikisaveFactory({ defaultWikiIo: wikiio.defaultWikiIo }, crypto, path);
const server = serverFactory({});
const page = pageFactory({});
const core = coreFactory({});

// 发行信息随产物内联：消费项目不需要额外的清单文件。
const release = {
  runtimeVersion: "5.5.2",
  knownRuntimeHashes: ["402db2f5f3cb5dd05188842991108c432ba80d01ba328972f91280497661ce36"],
  knownViewerHashes: ["0ecad1b05ee551947cb909bd37c2483857c639e0c464be298992755c3047816c","92926da30ab989988db85f33ec1d3a985989303fff664fe0097e8afe17b14ac4","6bbf63e788262f8815caa0665afb8ba089edf50986dccd49c58983e4fd228353","e73c089a2fe16d938ae977ab305b41a0d9713a00fbe6ba0c79fe3c3af3fe5485","bf9cfb7b9599cee24ed506ae47f69d955e6d7e3e45425db4dac3eb20ab2938b7","40589187a693e4d2a4328bc563887ebf51df6797e6ff09c1041fbd8f57cacadc","f11f86a6c3a7af76747adb53f75fb4dd84a1acc96dce01f51e6008f4a1f5bc37","79f9a7ab5fe8b7b56258b04a01542a3a91dcaa53ac3e14b6fdf985b6cb065ab8","16d6d8f05783d156fdbca5a38033bd3756aa61c581a1d96788de5a8cbeff08c2","4303683b6d96a35b8c4b76958a3eebf30d76166be63619c97c06f0824e7a0e16","7ad7d0dcdbfc01b7a82b24f7508a7ebb5ebb07ed9052eaae41c06061db9712f7","f95284a950a7cec1b35f1e847bf94ec88fff509f27805c41eda55ff6a59704c3","37394fac5db93becbb3b2b221dcfd260e794c971f372a2b31f4281e8a512207b","6152aa7efe83efe12cff86168e19652d144964767aa2305f3f44faf1b9fcff35","f785748a59931a0edf1b3b80050e0267c28ea92aab08432f83e08aa9ab218d27","92c487d98b8618395c489a3ed26a2236d59f7cea3893251efbb22601ceaa54ba","67ee78bf9f79f7c7fcf22051822e53201bac603d20ad360ae5d2334c43f7434f","9798a7b7c324fa2dde7b03d283075eae51590f9f3627e8b42652d8602b54947c","4baca30ab4532dc9da74480b1d6316055524a5a385af51904330d4e378a87902","88137cb4b053f329d3234b47c9f4ccc12717fd089995d06bdc292f37d9c4ef8f","9c6bec1f3d67bd7a699f77e92cab76e4fbdad648c9dca62b7d3eb91c381c92f9","286679e52510622dbf5e9a363f32b233145a3b0b3016de4cc5d75a255c9e6b4e","d193207e49ef04e700ebaa368f10d0cd2d076867c5a0b052c132e436730f05cc","436cc1c497ff8ec90c8139a0355d884fa27d53952a45885e16571d3048bd49d4","e9379af28d5aabb9061b263e6ff760fd109c1334a6305605202535d05757c267","2f293ef7748e3d0eecc743622181345f8a264c5ebc3792bda4db929d33ef1e87","c4f9467beb7dae37dff55a7f8eb70e2acb94019e6f8c2a1a6782b46caf8ff10e","4fcfc56f9ef032f12c59b6c198ac5add31de69372c77cdb1d2f20cd80c5a7658","cdc43635bbaa01149747f145a0debdf6f0d6e58c3031d07ce6efa8d868a1b7df","0201445aa16e4267179695d28e41467c99eeeb7b5e4ace4740c8c2f9848dcadf","9e2cf0e401e3cfd0c5b9ca445bb3af01d2db6465c7b1ce15380b97c9479a9780","c22d59bb6d3d6e9f5567368f2e0ae295b0ac94c80d477bec0daa90ba19e16537","11387c49bc22408c363ee8286957d9163d8947713fc8bdb6ca269ca06301ba5a"],
};

// 单文件产物自身即当前官方发行物。
await core.createCli({
  fs, path, crypto, process, http,
  store, lock, ledger, tags, cache, server, page,
  release,
  bundle: true,
  selfPath: path.resolve(process.argv[1] || '.'),
  // 统一选址（工单 14）：随包运行时注入同一份选址模块，避免副本漂移。
  selectDataRoot: dataroot.selectDataRoot, dataRootIdentity: dataroot.dataRootIdentity,
  // 任务召回（CLI recall）：与源码入口接同一份检索/分词/Wiki 召回实现。
  recall: {
    selectMemoryContext: retrieval.selectMemoryContext,
    selectLeanMemoryContext: retrieval.selectLeanMemoryContext,
    parseStructuredStore: retrieval.parseStructuredStore,
    compileQuery: tokenizer.compileQuery,
    extractWikiLink: wikirecall.extractWikiLink,
    resolveWikiLink: wikirecall.resolveWikiLink,
    locateWikiIndex: wikirecall.locateWikiIndex,
    buildWikiRecall: wikirecall.buildWikiRecall,
  },
  // 显式 Wiki 写入（CLI wiki save）：与源码入口接同一份提案绑定与落盘 IO。
  wikiSave: { createWikiSave: wikisave.createWikiSave },
}).run(process.argv.slice(2));
})().catch((error) => {
  console.error('PSM_ERROR: ' + (error && error.message ? error.message : String(error)));
  process.exit(1);
});
