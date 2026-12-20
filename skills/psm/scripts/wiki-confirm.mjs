// Wiki 收尾确认与逐页直写（工单 09，spec §5）。
//
// 与 memory-confirm.mjs（07 短判断）并列的独立模块：复用同一勾选信封
// { key, kind, content, evidence, confirm_token } 与 handle 语义（token 随
// 预览条目下发、用后即焚、重试先查现场），但写入不经 CLI 短判断栈，而是
// 注入的 Wiki IO（io.applyWikiPage / io.verifyWikiPage），由宿主提供具体
// 落盘实现。本模块零持久化、零网络、不自建锁。
//
// Wiki-first（spec §5.5）：页面写成功且 verifyWikiPage 校验（正文 + 索引）
// 通过才记 written；校验失败报 partial-failure，该项本轮可原地重试（先查
// 现场），不影响独立项。只选 Wiki 不写短判断、只选短判断不链接未创建页，
 // 由宿主编排；本模块只保证所选 Wiki 页逐页独立写入与分项报告。
import crypto from 'node:crypto';
import path from 'node:path';

const skip = (key, reason, detail) => ({ key, reason, detail });

/**
 * 纯函数：把收尾 Wiki 候选比对成可确认预览条目。
 * pages: [{ path, content, evidence, indexUpdates? }]；path 必须是项目内
 * 相对路径（不带 ..、不以 / 开头），content 非空，evidence 必填（spec §5.1）。
 * indexUpdates 由预览列明（勾选一并授权的必要索引更新），可选。
 */
export function planWikiPreview({ pages = [] } = {}) {
  const items = [];
  const skipped = [];
  const seen = new Set();
  for (const raw of pages || []) {
    if (!raw || typeof raw !== 'object') {
      skipped.push(skip(null, 'unqualified', 'Wiki 页提案必须是对象'));
      continue;
    }
    const p = String(raw.path ?? '').trim();
    if (!p || p.startsWith('/') || p.includes('..') || path.win32.isAbsolute(p) || /^[a-zA-Z]:/.test(p)) {
      skipped.push(skip(p || null, 'unqualified', '页面路径必须是项目内相对路径'));
      continue;
    }
    if (typeof raw.content !== 'string' || !raw.content.trim()) {
      skipped.push(skip(p, 'unqualified', '页面正文必须是非空字符串'));
      continue;
    }
    if (!raw.evidence || (typeof raw.evidence !== 'string' && typeof raw.evidence !== 'object')) {
      skipped.push(skip(p, 'unqualified', '缺少依据（evidence）'));
      continue;
    }
    if (seen.has(p)) { skipped.push(skip(p, 'duplicate', '与本次其他提案重复')); continue; }
    seen.add(p);
    items.push({
      key: `wiki:${p}`,
      kind: 'wiki',
      path: p,
      content: raw.content,
      evidence: raw.evidence ?? null,
      indexUpdates: Array.isArray(raw.indexUpdates) ? raw.indexUpdates : [],
      requires_standalone: false,
    });
  }
  return { items, skipped };
}

/**
 * 创建宿主持有的 Wiki 确认句柄：内部随机 token 绑定本轮预览条目快照
 * （与 07 memory-confirm 同语义）。token 随预览条目下发、勾选原样回传；
 * 换新 handle（或伪造 token）不可应用。句柄生命周期 = 本轮：已写键不可
 * 重复应用（already-done），失败项本轮可原地重试（先查现场）。
 */
export function createWikiConfirmHandle(preview) {
  const token = crypto.randomBytes(16).toString('hex');
  const state = {
    token,
    items: preview.items.map((item) => ({ ...item, confirm_token: token })),
    writtenKeys: new Set(),
    attemptedKeys: new Set(),
    // 正文已写、索引未过的条目（partial-failure）：重试只补授权索引，不重写正文。
    partialKeys: new Set(),
  };
  const byKey = () => new Map(state.items.map((item) => [item.key, item]));
  return {
    get token() { return token; },
    get items() { return state.items; },
    get writtenKeys() { return state.writtenKeys; },
    get attemptedKeys() { return state.attemptedKeys; },
    get partialKeys() { return state.partialKeys; },
    matches(envelope) {
      return Boolean(envelope)
        && envelope.confirm_token === token
        && typeof envelope.key === 'string'
        && byKey().has(envelope.key);
    },
    item(envelope) {
      const item = byKey().get(envelope.key);
      if (!item) return null;
      return envelope.kind === item.kind
        && (envelope.content ?? null) === (item.content ?? null)
        && (envelope.path ?? null) === (item.path ?? null)
        ? item : null;
    },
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

/** 重试先查现场：该页是否已达目标（正文与索引均校验通过）。 */
async function judgeDone(io, item) {
  if (typeof io.verifyWikiPage !== 'function') return false;
  try {
    const v = await io.verifyWikiPage(item);
    return v && v.ok === true && v.body === true && v.index === true;
    } catch { return false; }
}

/**
 * 复核并执行确认的 Wiki 条目。confirmed 只接受与 handle 内快照全等的信封；
 * 写前先读现场（verifyWikiPage 的 exists/current 报告）：已存在且正文 ≠ 预览
 * 的页面视为并发变更 → paused-conflict 暂停并附按现状重预览（current 成为新
 * 基准，重新勾选构成新的明确确认），独立项继续。每页独立：applyWikiPage 落盘
 * → verifyWikiPage 写后校验（正文+索引），通过才 written；索引失败报
 * partial-failure（同轮原地重试只补授权索引）；未选中条目如实报 declined；
 * 不误报失败、不落队列。
 */
export async function applyConfirmedWikiWrites(handle, io, { confirmed = [] } = {}) {
  const rows = [];
  const counts = { written: 0, 'already-done': 0, declined: 0, 'partial-failure': 0, failed: 0, 'stale-confirmation': 0, 'paused-conflict': 0 };
  const row = (key, kind, status, detail) => {
    counts[status] = (counts[status] || 0) + 1;
    rows.push({ key, kind, status, detail: detail ?? null });
  };
  const pausedItems = [];
  if (!handle) {
    for (const envelope of confirmed || []) {
      row(envelope?.key ?? null, 'wiki', 'stale-confirmation', '本会话没有可用的本轮 Wiki 确认句柄；须重新收尾预览并确认');
    }
    return { items: rows, counts };
  }
  const verified = async (item, page) => io.verifyWikiPage(page ?? item);
  const confirmedKeys = new Set((confirmed || []).map((e) => e?.key).filter(Boolean));
  for (const envelope of confirmed || []) {
    if (!handle.matches(envelope)) { row(envelope?.key ?? null, 'wiki', 'stale-confirmation', '确认信封与本轮 Wiki 预览不符（token 不符或条目不存在）'); continue; }
    const item = handle.item(envelope);
    if (!item) { row(envelope.key, 'wiki', 'stale-confirmation', '信封与预览条目字段不一致，须重新预览确认'); continue; }
    if (handle.writtenKeys.has(item.key)) { row(item.key, 'wiki', 'already-done', '本轮已写入，不重复应用'); continue; }
    // 写前现场守卫（spec §5.6）：预览后页面已被并发写入（exists 且正文 ≠ 预览）
    // → 该项暂停、不覆盖现场；按现状刷新进重预览，重新勾选才可再应用。
    if (!handle.partialKeys.has(item.key)) {
      try {
        const scene = await verified(item, item);
        if (scene && scene.exists === true
          && String(scene.current ?? '') !== String(item.content ?? '')) {
          handle.attemptedKeys.add(item.key);
          row(item.key, 'wiki', 'paused-conflict',
            `页面已被并发修改（现场 ${String(scene.current ?? '').length} 字 ≠ 预览）；独立项继续，该项须按现状重新确认`);
          pausedItems.push({ ...item, content: scene.current ?? item.content });
          continue;
        }
      } catch { /* 现场读不到时按可写继续，写入侧会给出具体错误 */ }
    }
    // 重试先查现场：已达目标（正文+索引校验通过）不重写。
    if (handle.attemptedKeys.has(item.key) && !handle.partialKeys.has(item.key)) {
      if (await judgeDone(io, item)) { row(item.key, 'wiki', 'already-done', '重试复核：已达目标'); continue; }
    }
    // 部分失败（正文已写、索引未过）的原地重试：不重写正文，只补授权索引更新，
    // 再走同一写后校验；索引仍未过则维持 partial-failure。
    if (handle.partialKeys.has(item.key)) {
      handle.attemptedKeys.add(item.key);
      try {
        const scene = await verified(item, { ...item, indexUpdates: [] });
        if (scene?.body !== true) {
          row(item.key, 'wiki', 'paused-conflict', '重试前正文与批准内容不符；不补索引，须重新预览');
          continue;
        }
        await io.applyWikiPage({ ...item, retryIndexOnly: true });
        const verify = await io.verifyWikiPage(item);
        const bodyOk = verify && verify.ok === true && verify.body === true;
        const indexOk = verify && verify.index === true;
        if (bodyOk && indexOk) {
          handle.writtenKeys.add(item.key);
          handle.partialKeys.delete(item.key);
          row(item.key, 'wiki', 'written', `索引补写完成并校验通过（正文未重写）：${item.path}`);
        } else if (bodyOk) {
          row(item.key, 'wiki', 'partial-failure', '索引补写后校验仍未通过（正文保持已写）；本轮重试只补经复核的已授权索引更新');
        } else {
          row(item.key, 'wiki', 'failed', `索引补写后正文校验失败：${verify ? JSON.stringify(verify) : '无校验结果'}`);
        }
      } catch (error) {
        row(item.key, 'wiki', 'partial-failure', `索引补写失败（正文保持已写）：${String((error && error.message) || error)}`);
      }
      continue;
    }
    handle.attemptedKeys.add(item.key);
    try {
      const applied = await io.applyWikiPage(item);
      if (typeof applied?.indexError === 'string') {
        handle.partialKeys.add(item.key);
        row(item.key, 'wiki', 'partial-failure', `正文已写入但索引提交失败：${applied.indexError}`);
        continue;
      }
      const verify = await io.verifyWikiPage(item);
      const bodyOk = verify && verify.ok === true && verify.body === true;
      const indexOk = verify && verify.index === true;
      if (bodyOk && indexOk) {
        handle.writtenKeys.add(item.key);
        handle.partialKeys.delete(item.key);
        row(item.key, 'wiki', 'written', `页面 ${item.path} 已写入并校验（正文+索引）`);
      } else if (bodyOk && !indexOk) {
        handle.partialKeys.add(item.key);
        row(item.key, 'wiki', 'partial-failure', '正文已写入但索引校验未通过；本轮重试只补经复核的已授权索引更新');
      } else {
        row(item.key, 'wiki', 'failed', `页面写入校验未通过：${verify ? JSON.stringify(verify) : '无校验结果'}`);
      }
    } catch (error) {
      row(item.key, 'wiki', 'failed', String((error && error.message) || error));
    }
  }
  // 未选中的本轮条目：如实报 declined。
  for (const item of handle.items) {
    if (confirmedKeys.has(item.key)) continue;
    if (handle.writtenKeys.has(item.key)) continue;
    const prior = rows.find((r) => r.key === item.key);
    if (prior) continue;
    row(item.key, 'wiki', 'declined', '未选中，不写入');
  }
  // 并发暂停项按现状刷新回 handle：rePreview 返回带 token 的新信封
  // （current 成为新基准正文），宿主重新勾选构成新的明确确认。
  let rePreview = null;
  if (pausedItems.length) {
    // refresh 内部会盖上 handle 自己的 confirm_token（与 07 同契约）。
    handle.refresh(pausedItems);
    const pausedKeys = new Set(pausedItems.map((item) => item.key));
    rePreview = { items: handle.items.filter((item) => pausedKeys.has(item.key)) };
  }
  return { items: rows, counts, rePreview };
}
