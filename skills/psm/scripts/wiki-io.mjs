// 项目内缺省 Wiki 落盘 IO（工单 09，原生 Wiki 契约，spec §0.1/§3.1/§5）。
//
// 固定根：<所选库目录>/wiki/，唯一自动索引 index.md；
// 库目录由统一选址决定（工单 14）：新库 .psm/wiki/，沿用旧库 .project-self-memory/wiki/。
// 只由 PSM 管理，不查找、不迁移、不采纳任何旧共享 Wiki 位置。
//
// 安全契约（HC 门禁）：
//   1. 首写创建：固定根目录与 index.md 只在首次确认页写入时创建；预览、
//      校验、未确认、只选短判断零创建（resolveInside 只读、不 mkdir）。
//   2. 物理包含性：所有路径限固定根内；绝对路径、.. 穿越、绝对盘符一律
//      拒绝；现存父链 realpath 核对不逃出固定根（junction/符号链接越界拒绝）；
//      已存在目标必须是普通文件（目录/设备拒绝）。
//   3. 真执行真回读：授权索引更新逐条追加写（已存在 snippet 不重复）、
//      临时文件 + rename 原子替换，写后回读命中；正文回读逐字节比对。
//   4. retryIndexOnly 重试轮：只执行授权索引更新，绝不重写页面正文。
//   5. 现场报告：verifyWikiPage 返回 exists/current（现场正文），供并发
//      守卫与按现状重预览取基准。
import fs from 'node:fs';
import path from 'node:path';
import { dataRootIdentity, selectDataRoot } from './data-root.mjs';

/** 越界/非普通文件/选址缺失统一错误。 */
const refuse = (message) => { const e = new Error(message); e.name = 'WikiIoRefused'; throw e; };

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

/**
 * 真正执行授权索引更新（只允许固定索引 index.md）：snippet 非空；追加式
 * 写入（已存在 snippet 不重复）；写后回读核对包含性；失败如实抛错。
 */
function applyIndexUpdates(wikiRootAbs, updates) {
  const results = [];
  for (const u of updates || []) {
    if (path.resolve(wikiRootAbs, String(u.path ?? '')) !== path.join(wikiRootAbs, 'index.md')) {
      refuse(`索引更新路径越出固定索引（只允许 index.md，且不得穿越根外）: ${u.path}`);
    }
    const { real } = resolveInsideWikiRoot(wikiRootAbs, u.path);
    const snippet = String(u.snippet ?? '');
    if (!snippet.trim()) refuse(`索引更新缺少 snippet: ${u.path}`);
    let before = '';
    if (fs.existsSync(real)) before = fs.readFileSync(real, 'utf8');
    if (before.includes(snippet)) { results.push({ path: u.path, already: true }); continue; }
    const tmp = `${real}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, before.endsWith('\n') || before === '' ? before + snippet + '\n' : before + '\n' + snippet + '\n', { encoding: 'utf8', flag: 'wx' });
    try {
      fs.renameSync(tmp, real);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* 保留实际提交错误 */ }
      throw error;
    }
    const after = fs.readFileSync(real, 'utf8');
    if (!after.includes(snippet)) refuse(`索引更新写入后回读未命中: ${u.path}`);
    results.push({ path: u.path, applied: true });
  }
  return results;
}

/** 回读校验索引更新（不写入）。 */
function checkIndexUpdates(wikiRootAbs, updates) {
  for (const u of updates || []) {
    if (path.resolve(wikiRootAbs, String(u.path ?? '')) !== path.join(wikiRootAbs, 'index.md')) return false;
    const { real } = resolveInsideWikiRoot(wikiRootAbs, u.path);
    let body = '';
    try { body = fs.readFileSync(real, 'utf8'); } catch { return false; }
    if (!body.includes(String(u.snippet ?? ''))) return false;
  }
  return true;
}

/**
 * 构造项目内缺省 Wiki IO（固定根 .project-self-memory/wiki/）。见模块头
 * 注释的安全契约。首写创建由 applyWikiPage 的 mkdir 承担（只在确认写入
 * 路径上发生）；resolveInside/verifyWikiPath 均只读、零创建。
 */
export function defaultWikiIo(projectRoot, { expectedRoot } = {}) {
  const root = path.resolve(String(projectRoot || ''));
  const base = expectedRoot ? JSON.parse(expectedRoot)[0] : selectDataRoot(root).dir;
  const wikiRootAbs = path.join(base, 'wiki');
  const checkRoot = () => {
    if (expectedRoot && dataRootIdentity(root) !== expectedRoot) refuse('所选库目录已变化，须重新预览并确认');
  };
  return {
    async applyWikiPage(page) {
      checkRoot();
      // 先验证整份提案（页 + 全部索引更新都限固定根内），再写：
      // 任一路径越界 → 整体拒绝、零创建零写入。
      const resolvedPage = resolveInsideWikiRoot(wikiRootAbs, page.path);
      for (const u of page.indexUpdates || []) {
        if (path.resolve(wikiRootAbs, String(u.path ?? '')) !== path.join(wikiRootAbs, 'index.md')) {
          refuse(`索引更新路径越出固定索引（只允许 index.md，且不得穿越根外）: ${u.path}`);
        }
        const index = resolveInsideWikiRoot(wikiRootAbs, u.path);
        if (page.createOnly === true && index.real !== index.abs) refuse('Wiki 固定索引不能指向其他文件');
      }
      if (page.createOnly === true && resolvedPage.real !== resolvedPage.abs) refuse('Wiki 页面不能指向其他文件');
      if (page.retryIndexOnly === true) {
        // 重试轮：只补授权索引，正文保持已写（绝不整页重写、不建目录）。
        const before = fs.readFileSync(resolveInsideWikiRoot(wikiRootAbs, page.path, { mustBeFile: true }).real, 'utf8');
        if (before !== String(page.content)) refuse('重试前正文与批准内容不符；不补索引，须重新预览');
        const applied = applyIndexUpdates(wikiRootAbs, page.indexUpdates);
        return { ok: true, indexOnly: true, applied };
      }
      // 首写创建（spec §3.1）：只有走到这条确认写入路径才建固定根目录。
      fs.mkdirSync(path.dirname(resolvedPage.abs), { recursive: true });
      const tmp = `${resolvedPage.abs}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmp, String(page.content), { encoding: 'utf8', flag: 'wx' });
      try {
        // CLI 的新增预览若过期，排他发布也不会覆盖另一个写入方的新页。
        if (page.createOnly === true) fs.linkSync(tmp, resolvedPage.abs);
        else fs.renameSync(tmp, resolvedPage.abs);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      try {
        const applied = applyIndexUpdates(wikiRootAbs, page.indexUpdates);
        return { ok: true, path: resolvedPage.abs, applied };
      } catch (error) {
        // 正文已经提交，交给本轮句柄记录部分失败；不要重新走正文写入。
        return { ok: false, indexError: error.message };
      }
    },
    async verifyWikiPage(page) {
      checkRoot();
      const { abs, real } = resolveInsideWikiRoot(wikiRootAbs, page.path);
      if (page.createOnly === true) {
        if (real !== abs) refuse('Wiki 页面不能指向其他文件');
        for (const update of page.indexUpdates || []) {
          const index = resolveInsideWikiRoot(wikiRootAbs, update.path);
          if (index.real !== index.abs) refuse('Wiki 固定索引不能指向其他文件');
        }
      }
      // 现场报告（并发守卫依据）：exists + current（现场正文逐字回读）。
      // 全程只读：不创建固定根、不创建索引。
      let exists = false;
      let current = null;
      let bodyOk = false;
      try {
        current = fs.readFileSync(real, 'utf8');
        exists = true;
        bodyOk = current === String(page.content);
      } catch { exists = false; current = null; bodyOk = false; }
      const updates = page.indexUpdates || [];
      const indexOk = checkIndexUpdates(wikiRootAbs, updates);
      return { ok: true, body: bodyOk, index: indexOk, exists, current };
    },
  };
}

export default defaultWikiIo;
