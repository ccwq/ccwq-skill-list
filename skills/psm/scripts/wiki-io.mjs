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
import fs from 'node:fs';
import path from 'node:path';
import { dataRootIdentity, selectDataRoot } from './data-root.mjs';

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

export default defaultWikiIo;
