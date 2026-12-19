#!/usr/bin/env node
/**
 * 收尾确认与短判断直接写入（spec §5，工单 07）。
 *
 * 授权模型（seam 验收要点）：授权不在「可猜的 task_id」上重建，而是宿主
 * 从本会话的 MemorySession 手里拿到的 confirm handle（内部随机 token）。
 * handle 绑定该轮预览的确切条目快照；没有 handle（或换了新会话实例）就
 * 无法确认任何条目——新实例 + 猜 ID 不可伪造。handle 用后即焚：一轮只可
 * 完整应用一次；同轮重试只能对失败项重试（已成功项保持已写结果）。
 *
 * 写入模型（CAS 而非 TOCTOU）：对既有记录的改动带 --expect-version，
 * CLI 在读取库之后、save() 的 memory.lock 内基线复核之前做版本比对；
 * 窗口内任何并发改动都会得到 PSM_VERSION_CONFLICT，该项暂停等待重新确认，
 * 独立项继续。本模块不自建锁，全部经既有 runner → CLI 写入栈。
 *
 * 零持久化：不创建候选文件、不写 cache、不建任何队列。cache 暂存路径
 * （auto_rate 投票）保持原样，由工单 08 重构。
 *
 * 信封契约（08/09 扩展点，见 evidence-07）：
 *   预览条目 item = { key, kind, type, content, target, target_record_version,
 *                     group, evidence, diff, requires_standalone, round_id }
 *   逐条结果 row  = { key, kind, status, detail }
 *   status ∈ written | already-done | declined | paused-conflict |
 *            stale-confirmation | refused | failed
 *   08（可信反馈）可加 kind 'rate'，09（Wiki）可加 kind 'wiki'，共用勾选信封。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { TYPES } from './memory-store.mjs';
import { parseStore } from './memory-store.mjs';
import { parseStructuredStore } from './memory-retrieval.mjs';
import { appendEventLockedHeld, recordVersion } from './evidence-ledger.mjs';
import { acquireStoreLocksSync, memoryPaths } from './memory-lock.mjs';
import { dataRootIdentity } from './data-root.mjs';

const KINDS = new Set(['add', 'revise', 'retire', 'delete']);
const RATE_KINDS = new Set(['applied_success', 'still_valid', 'applied_failure']);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const skip = (key, reason, detail) => ({ key, reason, detail });
const safeParse = (text) => { try { return JSON.parse(text); } catch { return null; } };

/** 投票方向（不改评分算法：正/负向各记一条既有 kind 的事件）。 */
const RATE_OPS = new Map([
  ['applied_success', '+1'],
  ['still_valid', '+1'],
  ['applied_failure', '-1'],
]);

/**
 * 纯函数：对「当前记录 × 提案」做内存比对，产出可确认条目与跳过清单。
 * 不展示猜测、重复或无变化条目；无可选条目时 items 为空（宿主不打扰用户）。
 * 物理删除（kind 'delete'）标 requires_standalone，须独立明确选择；
 * 失效（kind 'retire'）保留历史，仅是勾选建议。
 */
export function planSavePreview({ records = [], proposals = [] } = {}) {
  const byId = new Map((records || []).map((r) => [String(r.id), r]));
  const items = [];
  const skipped = [];
  const seen = new Set();
  for (const [index, raw] of (proposals || []).entries()) {
    if (!raw || typeof raw !== 'object') {
      skipped.push(skip(null, 'unqualified', '提案必须是对象'));
      continue;
    }
    const kind = KINDS.has(raw.kind) ? raw.kind : (raw.target ? 'revise' : 'add');
    const key = `${kind}:${kind === 'add' ? index + 1 : raw.target}`;
    if (seen.has(key)) { skipped.push(skip(key, 'duplicate', '与本次其他提案重复')); continue; }
    seen.add(key);
    // 物理删除不需要正文；其余 kind 只提议有依据、有正文的条目（spec §5.1）。
    if (kind !== 'delete') {
      if (typeof raw.content !== 'string' || !raw.content.trim()) {
        skipped.push(skip(key, 'unqualified', '正文必须是非空字符串'));
        continue;
      }
      if (!raw.evidence || (typeof raw.evidence !== 'string' && typeof raw.evidence !== 'object')) {
        skipped.push(skip(key, 'unqualified', '缺少依据（evidence）'));
        continue;
      }
    } else if (!raw.evidence) {
      skipped.push(skip(key, 'unqualified', '缺少依据（evidence）'));
      continue;
    }
    if (kind === 'add') {
      if (raw.verified !== true || raw.isNew !== true || raw.conflictFree !== true) {
        skipped.push(skip(key, 'unqualified', '缺少 verified/isNew/conflictFree 证明'));
        continue;
      }
      if (!TYPES.has(raw.type)) { skipped.push(skip(key, 'unqualified', `非法类型: ${raw.type}`)); continue; }
      const existing = (records || []).find((r) => r.status === 'active'
        && String(r.content || '').trim() === raw.content.trim());
      if (existing) { skipped.push(skip(key, 'duplicate', `已存在 active 记录 ${existing.id}`)); continue; }
      items.push({
        key, kind, type: raw.type, content: raw.content.trim(),
        target: null, target_record_version: null, group: raw.group || null,
        evidence: raw.evidence ?? null, diff: null, requires_standalone: false,
        // 工单 09 链接门：预览独立成立的无链接备用文本（Wiki 未完成时可保存）。
        linkless_content: typeof raw.linkless_content === 'string' && raw.linkless_content.trim()
          ? raw.linkless_content.trim() : null,
      });
      continue;
    }
    const record = byId.get(String(raw.target));
    if (!record) { skipped.push(skip(key, 'target-missing', `目标记录不存在: ${raw.target}`)); continue; }
    const version = record.record_version || recordVersion(record);
    if (kind === 'revise') {
      const after = raw.content.trim();
      if (String(record.content || '').trim() === after) {
        skipped.push(skip(key, 'no-change', `目标 ${record.id} 已是目标内容`));
        continue;
      }
      items.push({
        key, kind, type: record.type, content: after,
        target: String(record.id), target_record_version: version, group: record.group || null,
        evidence: raw.evidence ?? null,
        diff: { before: String(record.content || ''), after },
        requires_standalone: false,
      });
      continue;
    }
    // retire（标失效，保留历史）与 delete（物理删除，须独立明确选择）。
    items.push({
      key, kind, type: record.type,
      content: kind === 'retire' ? String(record.content || '') : null,
      target: String(record.id), target_record_version: version, group: record.group || null,
      evidence: raw.evidence ?? null,
      diff: kind === 'retire' ? { before: String(record.content || ''), after: `status: disabled（${String(record.content || '')}）` } : null,
      requires_standalone: kind === 'delete',
    });
  }
  return { items, skipped };
}

/**
 * 纯函数：把「可信宿主、实际采用、可直接归因」的结构化使用证据规划为独立的
 * 反馈预览条目（spec §5.7/§7.1，工单 08）。
 *
 * 提示词宿主不凭模型判断投票（CONTEXT.md「可信宿主证据」）：模型自述、仅召回、
 * 整体任务成败或原因不明均不得进入反馈；规则与 MemorySession.recordEvidence
 * 的内存门槛一致——宿主提交（hostProvided）+ 直接因果（direct_causal），
 * 或宿主确认结果（host_confirmed + direct_adoption/direct_result）。
 * 方向仍按既有评分语义映射（正/负向事件各计一次），不改评分算法。
 */
export function planRatePreview({ records = [], evidence = [], taskId = '' } = {}) {
  const byId = new Map((records || []).map((r) => [String(r.id), r]));
  const items = [];
  const skipped = [];
  // 按可核验使用结果去重（复核门禁 08-4），不按记录粗去重：同记录的独立结果
  // （各自稳定的 event_id）互不遮挡。缺少独立结果标识时保守派生（kind+观察
  // 摘要），同一种声明在本轮仍只计一次；同一 event_id 重复提交必被去重。
  const seen = new Set();
  const resultKey = (raw, id, kind) => {
    const explicit = String(raw.event_id ?? raw.eventId ?? '').trim();
    if (explicit) return `id:${explicit}`;
    const observation = isPlainObject(raw.direct_result) || isPlainObject(raw.directResult)
      ? JSON.stringify(raw.direct_result ?? raw.directResult)
      : String(raw.observed_at ?? raw.observedAt ?? '');
    return `derived:${crypto.createHash('sha256').update(`${id}|${kind}|${observation}`, 'utf8').digest('hex')}`;
  };
  for (const [index, raw] of (evidence || []).entries()) {
    if (!raw || typeof raw !== 'object') {
      skipped.push(skip(null, 'unqualified', '证据必须是对象'));
      continue;
    }
    const id = String(raw.recordId ?? raw.record_id ?? '');
    const record = byId.get(id);
    if (!record) { skipped.push(skip(null, 'target-missing', `目标记录不存在: ${id || '(空)'}`)); continue; }
    const rawKind = String(raw.kind ?? '');
    const dedupKey = resultKey(raw, id, rawKind);
    if (seen.has(dedupKey)) { skipped.push(skip(null, 'duplicate', `同一使用结果在本轮重复提交: ${id}（${dedupKey.startsWith('id:') ? `event ${dedupKey.slice(3)}` : '相同声明'}）`)); continue; }
    seen.add(dedupKey);
    if (record.status !== 'active') {
      skipped.push(skip(null, 'unqualified', `目标记录 ${id} 非 active，不计反馈`)); continue;
    }
    const version = String(raw.record_version ?? raw.recordVersion ?? record.record_version ?? recordVersion(record));
    if (version !== (record.record_version || recordVersion(record))) {
      skipped.push(skip(null, 'paused-conflict', `目标记录 ${id} 版本已变化，须基于现状重新评估`)); continue;
    }
    const kind = rawKind;
    if (!RATE_KINDS.has(kind)) {
      skipped.push(skip(null, 'unqualified', `证据 kind ${kind || '(空)'} 不构成使用反馈`)); continue;
    }
    if (raw.source !== undefined && raw.source !== null && String(raw.source) !== 'automatic'
      && String(raw.source) !== 'system') {
      skipped.push(skip(null, 'unqualified', `证据 source ${String(raw.source)} 不属于宿主通道`)); continue;
    }
    const hostProvided = raw.hostProvided === undefined ? true : raw.hostProvided === true;
    const hostConfirmed = raw.host_confirmed === true || raw.hostConfirmed === true;
    const directCausal = raw.direct_causal === true || raw.directCausal === true;
    const directAdoption = raw.direct_adoption === true || raw.directAdoption === true
      || raw.directly_adopted === true || raw.directlyAdopted === true;
    const directResult = raw.direct_result === true || isPlainObject(raw.direct_result)
      || raw.directResult === true || isPlainObject(raw.directResult);
    // 可信门槛（与 recordEvidence 同一规则）：负向须宿主提交且直接因果；
    // 正向须宿主确认直接采用或直接结果。不满足即「无法直接归因」，
    // 不投票也不扣分；来源被显式标记为非宿主时正负分均拒绝。
    let direction = RATE_OPS.get(kind);
    if (direction === '-1' && (!hostProvided || !directCausal)) direction = null;
    if (direction === '+1' && (!hostProvided || !(directCausal || (hostConfirmed && (directAdoption || directResult))))) {
      direction = null;
    }
    if (!direction) {
      skipped.push(skip(null, 'unqualified', `证据 ${id} 缺少可信宿主的直接归因，不计反馈`)); continue;
    }
    const outcomeText = isPlainObject(raw.direct_result) || isPlainObject(raw.directResult)
      ? JSON.stringify(raw.direct_result ?? raw.directResult)
      : String(raw.observed_at ?? raw.observedAt ?? kind);
    const eventId = String(raw.event_id ?? raw.eventId ?? `rate-${taskId || 'task'}-${id}-${version.slice(0, 12)}`);
    items.push({
      // 键按可核验使用结果区分（复核门禁 08-4）：同记录的独立结果（各自
      // event_id）各占一条，确认互不遮挡；键尾以 event_id 派生串区分。
      key: `rate:${id}:${eventId.slice(-12)}`,
      kind: 'rate',
      type: record.type,
      content: null,
      target: id,
      target_record_version: version,
      group: record.group || null,
      // 依据内嵌宿主结构化观察原文；reason 供勾选界面直接展示。
      evidence: {
        reason: `使用反馈：${kind}（${direction === '+1' ? '有效' : '失效'}）`,
        observation: outcomeText,
        event_kind: kind,
        direction,
        event_id: eventId,
        task_id: String(taskId || ''),
      },
      diff: null,
      requires_standalone: false,
      rate: { direction, event_kind: kind },
    });
  }
  return { items, skipped };
}

/** 只读当前库记录（经 runner 调 CLI inspect，与 beginTask 同一解析路径）。 */
export function readCurrentRecords({ runCli, projectRoot, node, cliPath, confirmLibrary }) {
  const result = runCli({ node, cliPath, projectRoot, dataRootIdentity: confirmLibrary, args: ['inspect'] });
  const model = parseStructuredStore(result.stdout);
  return (model.records || []).map((record) => ({
    ...record, record_version: record.record_version || recordVersion(record),
  }));
}

/**
 * 创建宿主持有的确认句柄：内部 token 绑定本轮预览条目快照。
 * token 随预览条目一起交给宿主（savePreview.items 内嵌 confirm_token），
 * 宿主勾选时原样回传；只有持有 handle 的同一 MemorySession 实例能应用——
 * 新实例 + 猜 task_id/条目键不可伪造（其 handle 为 null 或 token 不符）。
 * 句柄生命周期 = 本轮（同一实例）：已写键不可重复应用（报 already-done），
 * 失败项可在本轮重试（重试先查现场）；条目可被 refresh（并发暂停后按现状
 * 刷新目标版本），旧信封因字段不符被拒。
 */
export function createConfirmHandle(preview) {
  const token = crypto.randomBytes(16).toString('hex');
  const state = {
    token,
    items: preview.items.map((item) => ({ ...item, confirm_token: token })),
    writtenKeys: new Set(),     // 已成功写入：重复应用一律 already-done
    attemptedKeys: new Set(),   // 至少尝试过一次：再次出现在 confirmed 里即视为重试
    terminalKeys: new Set(),    // 已给出终态行（refused 等）：不再补报 declined
  };
  const byKey = () => new Map(state.items.map((item) => [item.key, item]));
  return {
    get token() { return token; },
    get items() { return state.items; },
    get writtenKeys() { return state.writtenKeys; },
    get attemptedKeys() { return state.attemptedKeys; },
    get terminalKeys() { return state.terminalKeys; },
    // 消费端校验：token、键存在；字段全等在 item() 里比。
    matches(envelope) {
      return Boolean(envelope)
        && envelope.confirm_token === token
        && typeof envelope.key === 'string'
        && byKey().has(envelope.key);
    },
    item(envelope) {
      const item = byKey().get(envelope.key);
      if (!item) return null;
      // 工单 09 链接门：勾选 use_linkless_fallback 时按预览内的无链接备用
      // 文本比对（Wiki 未完成的已授权降级写入），否则按预览正文全等比对。
      const expectedContent = envelope.use_linkless_fallback === true
        ? (item.linkless_content ?? item.content)
        : item.content;
      return envelope.kind === item.kind
        && (envelope.content ?? null) === (expectedContent ?? null)
        && (envelope.target ?? null) === (item.target ?? null)
        && (envelope.target_record_version ?? null) === (item.target_record_version ?? null)
        ? item : null;
    },
    /** 并发暂停后按现状刷新条目（替换 byKey 映射，token 不变）。 */
    refresh(refreshedItems) {
      const refreshedKeys = new Set(refreshedItems.map((item) => item.key));
      state.items = [
        ...state.items.filter((item) => !refreshedKeys.has(item.key)),
        ...refreshedItems.map((item) => ({ ...item, confirm_token: token })),
      ];
      state.attemptedKeys = new Set([...state.attemptedKeys].filter((key) => !refreshedKeys.has(key)));
    },
  };
}

/** 重试先查现场：该条目基于当前库记录是否已达目标。 */
function judgeDone(item, record) {
  // 反馈条目无「现场已达」判据：幂等由 durable event_id 在写入侧兜底
  // （appendEventLockedHeld 重复即 duplicate → already-done），不做记录级近似。
  if (item.kind === 'rate') return false;
  if (item.kind === 'add') {
    return Boolean(record) && record.status === 'active'
      && String(record.content || '').trim() === String(item.content || '').trim();
  }
  if (!record) return item.kind === 'delete'; // 目标已不存在：delete 已达目标，其余须重新评估
  if (item.kind === 'revise') return String(record.content || '').trim() === String(item.content || '').trim();
  if (item.kind === 'retire') return record.status === 'disabled';
  return false;
}

/**
 * 反馈直写（工单 08，复核门禁 08-2）：内部确认通道按 memory.lock→evidence.lock
 * 锁序取双锁，锁内重读 memory.md 复核目标记录当前版本与条目基准一致后才落账
 * （appendEvent 在已持锁序内再取 evidence.lock，合法嵌套）；版本漂移抛
 * PSM_VERSION_CONFLICT，零事件。公共旧 CLI `evidence append`（不带
 * --expect-version）语义不变，仍按宿主授权独立使用。
 */
function cliRateWrite(io, item) {
  // 统一选址（工单 14）：锁、记忆正文与账本都在所选库目录内。
  const { root } = memoryPaths(io.projectRoot, { baseDir: io.baseDir });
  const baseOpt = io.baseDir ? { baseDir: io.baseDir } : {};
  const payload = {
    schema_version: 1,
    event_id: item.evidence.event_id,
    record_id: item.target,
    record_version: item.target_record_version,
    task_id: item.evidence.task_id,
    kind: item.evidence.event_kind,
    source: 'automatic',
  };
  const checkRoot = () => {
    if (io.confirmLibrary && dataRootIdentity(io.projectRoot) !== io.confirmLibrary) {
      throw Error('PSM_CONFLICT: 所选库目录已变化，须重新预览并确认');
    }
  };
  checkRoot();
  const lease = acquireStoreLocksSync(root, { timeoutMs: 15000, ...baseOpt });
  try {
    checkRoot();
    // 锁内重读（不是用锁外缓存）：目标必须存在且版本与确认条目基准一致。
    const memoryFile = memoryPaths(root, baseOpt).memory;
    const model = parseStore(fs.readFileSync(memoryFile, 'utf8'));
    const record = (model.records || []).find((r) => String(r.id) === item.target);
    const currentVersion = record ? recordVersion(record) : null;
    if (!record || currentVersion !== item.target_record_version) {
      throw Error(`PSM_VERSION_CONFLICT: 记录 ${item.target} 已并发变更（期望 ${item.target_record_version}，现状 ${currentVersion ?? '不存在'}）；请重新预览确认`);
    }
    const result = appendEventLockedHeld(root, payload, baseOpt);
    return { stdout: JSON.stringify(result), stderr: '', status: 0 };
  } finally {
    lease.release();
  }
}

function cliWrite(runCli, io, item, envelope = {}) {
  if (item.kind === 'rate') return cliRateWrite(io, item);
  const base = { node: io.node, cliPath: io.cliPath, projectRoot: io.projectRoot, dataRootIdentity: io.confirmLibrary };
  // 工单 09 链接门：Wiki 未完成时的已授权降级——写预览时独立成立的无链接
  // 备用文本；仅 add 类条目降级，修订/失效仍按预览正文（另一路径另行确认）。
  const body = envelope.use_linkless_fallback === true && item.kind === 'add' && item.linkless_content
    ? item.linkless_content : item.content;
  if (item.kind === 'add') {
    return runCli({ ...base, args: ['add', '--type', item.type, ...(item.group ? ['--group', item.group] : [])], input: body });
  }
  if (item.kind === 'revise') {
    return runCli({ ...base, args: ['update', item.target, '--expect-version', item.target_record_version], input: item.content });
  }
  if (item.kind === 'retire') {
    return runCli({ ...base, args: ['status', item.target, 'disabled', '--expect-version', item.target_record_version] });
  }
  return runCli({ ...base, args: ['delete', '--ids', item.target, '--expect-version', item.target_record_version] });
}

/**
 * 复核并执行确认条目。confirmed 只接受「与 handle 内快照全等」的信封；
 * 同轮重试先查现场：已达目标报 already-done（幂等），expect-version 在 CLI
 * 侧复核并发（CAS），冲突项暂停等待重新确认。未选中的本轮条目如实报
 * declined；不误报失败、不落任何队列。
 */
export function applyConfirmedWrites(handle, io, { confirmed = [] } = {}) {
  const rows = [];
  const counts = { written: 0, 'already-done': 0, declined: 0, 'paused-conflict': 0, 'stale-confirmation': 0, refused: 0, failed: 0 };
  const row = (key, kind, status, detail) => {
    counts[status] = (counts[status] || 0) + 1;
    rows.push({ key, kind, status, detail: detail ?? null });
  };
  const executedKeys = new Set();
  if (!handle) {
    // 无 handle（新实例伪造、或实例已换）＝无法应用任何确认。
    for (const envelope of confirmed || []) {
      row(envelope?.key ?? null, envelope?.kind ?? null, 'stale-confirmation',
        '本会话没有可用的本轮确认句柄；须重新收尾预览并确认');
    }
    return { items: rows, counts };
  }
  let currentRecords = null;
  const recordsNow = () => {
    if (currentRecords) return currentRecords;
    currentRecords = new Map(readCurrentRecords(io).map((r) => [String(r.id), r]));
    return currentRecords;
  };
  for (const envelope of confirmed || []) {
    if (!handle.matches(envelope)) { row(envelope?.key ?? null, envelope?.kind ?? null, 'stale-confirmation', '确认信封与本轮预览不符（token 不符或条目不存在），须重新预览确认'); continue; }
    const item = handle.item(envelope);
    if (!item) { row(envelope.key, envelope.kind ?? null, 'stale-confirmation', '信封与预览条目字段不一致（现场可能已刷新），须重新预览确认'); continue; }
    // 已成功写入的键不可重复应用：重试先查现场，已达目标只报 already-done。
    if (handle.writtenKeys.has(item.key)) {
      row(item.key, item.kind, 'already-done', '本轮已写入，不重复应用');
      continue;
    }
    if (item.requires_standalone && envelope.standalone_confirmed !== true) {
      handle.terminalKeys.add(item.key);
      row(item.key, item.kind, 'refused', '物理删除须独立明确选择'); continue;
    }
    // 反馈条目写入前复核（§5.6）：目标消失或版本已并发变更时暂停该项，
    // 附基于现状的重预览重取确认，事件不得写到旧版本上（否则不投影到当前记录）。
    if (item.kind === 'rate') {
      try {
        const record = recordsNow().get(item.target);
        const currentVersion = record ? (record.record_version || recordVersion(record)) : null;
        if (!record || currentVersion !== item.target_record_version) {
          handle.attemptedKeys.add(item.key);
          row(item.key, item.kind, 'paused-conflict', record
            ? '目标记录已并发变更，反馈须基于现状重新确认'
            : '目标记录已不存在，反馈须重新评估');
          continue;
        }
      } catch { /* 现场读不到时按写入侧错误处理 */ }
    }
    // 重试先查现场（§5.9）：非首次尝试时，先复核该条是否已达目标。
    if (handle.attemptedKeys.has(item.key)) {
      try {
        const record = recordsNow().get(item.target ?? '');
        if (judgeDone(item, record)) { row(item.key, item.kind, 'already-done', `重试复核：已达目标（${item.target ?? item.key}）`); continue; }
        if (item.target && !record) {
          handle.terminalKeys.add(item.key);
          row(item.key, item.kind, 'paused-conflict', '目标已不存在，须重新评估'); continue;
        }
      } catch { /* 现场读不到时按首次尝试继续，写入侧会给出具体错误 */ }
    }
    handle.attemptedKeys.add(item.key);
    try {
      const result = cliWrite(io.runCli, io, item, envelope);
      handle.writtenKeys.add(item.key);
      executedKeys.add(item.key);
      if (item.kind === 'rate') {
        const staged = safeParse(result.stdout);
        // 同一次结果不重复计分：durable event_id 已在账本（含此前轮次写入或
        // `manual-` 授权重提）时如实报 already-done，不报新增成功。
        if (staged && staged.applied === false && staged.duplicate === true) {
          row(item.key, item.kind, 'already-done', `反馈事件 ${item.evidence.event_id} 已在证据账本，不重复计分`);
          continue;
        }
        row(item.key, item.kind, 'written', `反馈已计入证据账本（${item.evidence.event_id}）`);
        continue;
      }
      const recordId = item.kind === 'add' ? String(result.stdout || '').trim() : item.target;
      row(item.key, item.kind, 'written', item.kind === 'delete' ? '已删除（备份保留于 backups）'
        : item.kind === 'retire' ? '已标记失效，历史保留' : `记录 ${recordId}`);
    } catch (error) {
      const message = String((error && error.message) || error);
      row(item.key, item.kind, message.includes('PSM_VERSION_CONFLICT') || message.includes('PSM_CONFLICT')
        ? 'paused-conflict' : 'failed', message);
    }
  }
  // 未选中的本轮条目：如实报 declined；已给终态或已执行的键不重复补报。
  const confirmedKeys = new Set((confirmed || []).map((envelope) => envelope?.key).filter(Boolean));
  for (const item of handle.items) {
    if (confirmedKeys.has(item.key)) continue;
    if (executedKeys.has(item.key)) continue;
    if (handle.writtenKeys.has(item.key)) continue;
    if (handle.terminalKeys.has(item.key)) continue;
    const prior = rows.find((r) => r.key === item.key);
    if (prior) continue; // 本轮已有结果行（含 declined 本身），不重复
    row(item.key, item.kind, 'declined', '未选中，不写入');
  }
  return { items: rows, counts };
}
