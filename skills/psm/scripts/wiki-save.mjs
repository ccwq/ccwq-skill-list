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
import crypto from 'node:crypto';
import path from 'node:path';
import { defaultWikiIo } from './wiki-io.mjs';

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

export function createWikiSave(projectRoot, expectedRoot, raw) {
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
