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
import { TYPES } from './memory-store.mjs';
import { parseStructuredStore } from './memory-retrieval.mjs';
import { recordVersion } from './evidence-ledger.mjs';

const KINDS = new Set(['add', 'revise', 'retire', 'delete']);
const skip = (key, reason, detail) => ({ key, reason, detail });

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

/** 只读当前库记录（经 runner 调 CLI inspect，与 beginTask 同一解析路径）。 */
export function readCurrentRecords({ runCli, projectRoot, node, cliPath }) {
  const result = runCli({ node, cliPath, projectRoot, args: ['inspect'] });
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
 * handle 单次有效，应用后即焚。
 */
export function createConfirmHandle(preview) {
  const token = crypto.randomBytes(16).toString('hex');
  const items = preview.items.map((item) => ({ ...item, confirm_token: token }));
  const byKey = new Map(items.map((item) => [item.key, item]));
  return {
    token,
    items,
    skipped: preview.skipped,
    // 消费端校验：token、键、kind、正文、目标与基准版本全等才放行。
    matches(envelope) {
      return Boolean(envelope)
        && envelope.confirm_token === token
        && typeof envelope.key === 'string'
        && byKey.has(envelope.key);
    },
    item(envelope) {
      const item = byKey.get(envelope.key);
      return envelope.kind === item.kind
        && (envelope.content ?? null) === (item.content ?? null)
        && (envelope.target ?? null) === (item.target ?? null)
        && (envelope.target_record_version ?? null) === (item.target_record_version ?? null)
        ? item : null;
    },
  };
}

function cliWrite(runCli, io, item) {
  const base = { node: io.node, cliPath: io.cliPath, projectRoot: io.projectRoot };
  if (item.kind === 'add') {
    return runCli({ ...base, args: ['add', '--type', item.type, ...(item.group ? ['--group', item.group] : [])], input: item.content });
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
 * expect-version 在 CLI 侧复核并发（CAS），冲突项暂停等待重新确认。
 * 未选中的本轮条目如实报 declined；不误报失败、不落任何队列。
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
    // 无 handle（新实例伪造、或本轮已消费）＝无法应用任何确认。
    for (const envelope of confirmed || []) {
      row(envelope?.key ?? null, envelope?.kind ?? null, 'stale-confirmation',
        '本会话没有可用的本轮确认句柄；须重新收尾预览并确认');
    }
    return { items: rows, counts };
  }
  for (const envelope of confirmed || []) {
    const invalid = (key, kind, detail) => row(key, kind, 'stale-confirmation', detail);
    if (!handle.matches(envelope)) { invalid(envelope?.key ?? null, envelope?.kind ?? null, '确认信封与本轮预览不符（handle 已消费、token 不符或条目不存在），须重新预览确认'); continue; }
    const item = handle.item(envelope);
    if (!item) { invalid(envelope.key, envelope.kind ?? null, '信封与预览条目字段不一致，须重新预览确认'); continue; }
    if (item.requires_standalone && envelope.standalone_confirmed !== true) {
      row(item.key, item.kind, 'refused', '物理删除须独立明确选择'); continue;
    }
    try {
      const result = cliWrite(io.runCli, io, item);
      executedKeys.add(item.key);
      const recordId = item.kind === 'add' ? String(result.stdout || '').trim() : item.target;
      row(item.key, item.kind, 'written', item.kind === 'delete' ? '已删除（备份保留于 backups）'
        : item.kind === 'retire' ? '已标记失效，历史保留' : `记录 ${recordId}`);
    } catch (error) {
      const message = String((error && error.message) || error);
      row(item.key, item.kind, message.includes('PSM_VERSION_CONFLICT') || message.includes('PSM_CONFLICT')
        ? 'paused-conflict' : 'failed', message);
    }
  }
  // 未选中的本轮条目：如实报 declined，不误报失败。
  for (const item of handle.items) {
    if (!executedKeys.has(item.key) && !(confirmed || []).some((envelope) => envelope?.key === item.key)) {
      row(item.key, item.kind, 'declined', '未选中，不写入');
    }
  }
  return { items: rows, counts };
}
