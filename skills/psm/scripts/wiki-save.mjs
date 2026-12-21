// 显式 Wiki 保存：预览必须绑定所选库、提案与现场；不参与任务收尾。
import crypto from 'node:crypto';
import path from 'node:path';
import { defaultWikiIo } from './wiki-io.mjs';

function wikiProposal(raw) {
  const rel = typeof raw?.path === 'string' ? raw.path.replaceAll('\\', '/') : '';
  if (rel.startsWith('/') || /[:\0\r\n]/.test(rel) || rel.split('/').some((part) => !part || part === '.' || part === '..')
      || path.posix.extname(rel).toLowerCase() !== '.md' || rel.toLowerCase() === 'index.md') {
    throw Error('Wiki 页面必须是固定 Wiki 根内的 Markdown 相对路径，不能直接保存 index.md');
  }
  if (typeof raw.content !== 'string' || !raw.content.trim()) throw Error('Wiki 正文必须为非空字符串');
  if (Buffer.byteLength(raw.content, 'utf8') > 64 * 1024) throw Error('Wiki 正文超过 64 KiB 召回上限');
  if (typeof raw.evidence !== 'string' || !raw.evidence.trim()) throw Error('Wiki 提案必须附可核验的依据');
  if (!Array.isArray(raw.indexUpdates) || !raw.indexUpdates.length || raw.indexUpdates.some((item) =>
    item?.path !== 'index.md' || typeof item.snippet !== 'string' || !item.snippet.trim())) {
    throw Error('Wiki 提案须列明固定索引 index.md 的非空追加内容');
  }
  const indexUpdates = raw.indexUpdates.map(({ path: target, snippet }) => ({ path: target, snippet }));
  return { path: rel, content: raw.content, evidence: raw.evidence, indexUpdates };
}

export function createWikiSave(projectRoot, expectedRoot, raw) {
  const page = wikiProposal(raw);
  const request = { ...page, createOnly: true };
  const io = defaultWikiIo(projectRoot, { expectedRoot });
  async function preview() {
    const scene = await io.verifyWikiPage(request);
    if (scene.exists && !scene.body) return { status: 'conflict', path: page.path, current: scene.current };
    if (scene.body && scene.index) return { status: 'already-done', path: page.path };
    const revision = crypto.createHash('sha256').update(JSON.stringify([expectedRoot, page, scene.exists, scene.index])).digest('hex');
    return { status: 'ready', page, revision };
  }
  async function apply(approvedRevision) {
    const current = await preview();
    if (current.status !== 'ready' || current.revision !== approvedRevision) {
      throw Error('PSM_CONFLICT: Wiki 提案或现场与批准的预览不符；请重新预览');
    }
    const scene = await io.verifyWikiPage(request);
    if (scene.exists && !scene.body) throw Error('PSM_CONFLICT: Wiki 正文已变化；不覆盖');
    // 同正文只补索引；部分失败也只重试索引，不重写正文。
    let result;
    try {
      result = await io.applyWikiPage({ ...request, retryIndexOnly: scene.body });
    } catch (error) {
      if (!scene.body) throw error;
      return { status: 'partial-failure', path: page.path, message: error.message };
    }
    if (!result.ok) {
      try { result = await io.applyWikiPage({ ...request, retryIndexOnly: true }); } catch (error) {
        return { status: 'partial-failure', path: page.path, message: error.message };
      }
    }
    const checked = await io.verifyWikiPage(request);
    if (!checked.body || !checked.index) return { status: 'partial-failure', path: page.path, message: result.indexError ?? 'Wiki 正文或索引回读未通过' };
    return { status: 'written', path: page.path };
  }
  return { preview, apply };
}
