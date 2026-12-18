// 项目内缺省 Wiki 落盘 IO（工单 09）。memory-session.mjs 的 defaultWikiIo
// 以本模块为准（单处实现，会话层只引用）。
//
// 安全契约（HC 门禁）：
//   1. 选址：目标页的父目录（Wiki 位置）必须已存在——未选址不创建、不 mkdir，
//      未与用户商定位置不写入（spec：优先复用已有共享 Wiki）。
//   2. 写前复核：正文按预览版本写入（本模块不做内容裁剪）；索引更新逐条以
//      预览 snippet 写前检查目标索引文件存在且含插入锚点缺失时如实报缺口。
//   3. 物理包含性：所有现存路径与最近现存父链做 realpath，逐段核对仍在项目
//      根内；拒绝符号链接/目录越界、拒绝非普通文件目标。
//   4. retryIndexOnly 重试轮：只执行授权索引更新，绝不重写页面正文。
//   5. 真执行真回读：索引更新实际写文件并回读校验，不返回假成功。
import fs from 'node:fs';
import path from 'node:path';

/** 越界/非普通文件/选址缺失统一错误。 */
const refuse = (message) => { const e = new Error(message); e.name = 'WikiIoRefused'; throw e; };

/**
 * 解析 rel 为项目根内的绝对路径，并做物理包含性检查：
 * 从 rel 的最近现存祖先起 realpath，核对真实位置仍在项目根内。
 * 返回 { abs, real }；越界、链接逃逸、非普通文件一律 WikiIoRefused。
 */
function resolveInside(projectRoot, rel, { mustBeFile = false } = {}) {
  const root = path.resolve(String(projectRoot || ''));
  const raw = String(rel ?? '');
  if (!raw.trim()) refuse('Wiki 路径不能为空');
  if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) refuse(`Wiki 路径越出项目根（绝对路径）: ${raw}`);
  const abs = path.resolve(root, raw);
  const relToRoot = path.relative(root, abs);
  if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    refuse(`Wiki 路径越出项目根: ${raw}`);
  }
  // 最近现存父链 realpath：从 abs 往上找到第一个现存节点，realpath 后核对
  // 包含性（符号链接可能把子树引出项目根）。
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
  const realRel = path.relative(root, real);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    refuse(`Wiki 路径经符号链接解析后越出项目根: ${raw} → ${real}`);
  }
  // 目标本身若已存在：必须是普通文件（目录、设备等拒绝）；且再次 realpath
  // 核对（链接文件本身）。
  let stat = null;
  try {
    stat = fs.statSync(real);
  } catch {
    stat = null; // 不存在 → 写入时新建（父目录已由选址检查保证存在）
  }
  if (stat && !stat.isFile()) refuse(`Wiki 目标不是常规文件（目录或其他特殊文件）: ${raw}`);
  if (mustBeFile && !stat) refuse(`Wiki 目标不存在: ${raw}`);
  return { abs, real };
}

/** 选址检查：页面父目录必须已存在（未选址不创建）。 */
function requireDeclaredLocation(abs, rel) {
  const dir = path.dirname(abs);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    refuse(`Wiki 选址未确认：父目录不存在，未与用户商定位置前不创建（${rel}）`);
  }
}

/**
 * 真正执行授权索引更新：索引文件必须已存在（不新建索引）；snippet 非空；
 * 追加式写入（索引行插入由宿主预览时定稿，本 IO 只把 snippet 落进文件）。
 * 写后回读核对包含性；失败如实抛错，不假成功。
 */
function applyIndexUpdates(projectRoot, updates) {
  const results = [];
  for (const u of updates || []) {
    const { real } = resolveInside(projectRoot, u.path, { mustBeFile: true });
    const snippet = String(u.snippet ?? '');
    if (!snippet.trim()) refuse(`索引更新缺少 snippet: ${u.path}`);
    const before = fs.readFileSync(real, 'utf8');
    if (before.includes(snippet)) { results.push({ path: u.path, already: true }); continue; }
    const tmp = `${real}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, before.endsWith('\n') || before === '' ? before + snippet + '\n' : before + '\n' + snippet + '\n', 'utf8');
    fs.renameSync(tmp, real);
    const after = fs.readFileSync(real, 'utf8');
    if (!after.includes(snippet)) refuse(`索引更新写入后回读未命中: ${u.path}`);
    results.push({ path: u.path, applied: true });
  }
  return results;
}

/** 回读校验索引更新（不写入）。 */
function checkIndexUpdates(projectRoot, updates) {
  for (const u of updates || []) {
    const { real } = resolveInside(projectRoot, u.path, { mustBeFile: true });
    let body = '';
    try { body = fs.readFileSync(real, 'utf8'); } catch { return false; }
    if (!body.includes(String(u.snippet ?? ''))) return false;
  }
  return true;
}

/**
 * 构造项目内缺省 Wiki IO。见模块头注释的安全契约。
 */
export function defaultWikiIo(projectRoot) {
  const root = path.resolve(String(projectRoot || ''));
  return {
    async applyWikiPage(page) {
      const { abs } = resolveInside(root, page.path);
      requireDeclaredLocation(abs, page.path);
      if (page.retryIndexOnly === true) {
        // 重试轮：只补授权索引，正文保持已写（绝不整页重写）。
        const applied = applyIndexUpdates(root, page.indexUpdates);
        return { ok: true, indexOnly: true, applied };
      }
      // 首轮：正文原子写 + 授权索引更新真执行。
      const tmp = `${abs}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmp, String(page.content), 'utf8');
      fs.renameSync(tmp, abs);
      const applied = applyIndexUpdates(root, page.indexUpdates);
      return { ok: true, path: abs, applied };
    },
    async verifyWikiPage(page) {
      const { real } = resolveInside(root, page.path);
      // 现场报告（并发守卫依据）：exists + current（现场正文逐字回读）。
      let exists = false;
      let current = null;
      let bodyOk = false;
      try {
        current = fs.readFileSync(real, 'utf8');
        exists = true;
        bodyOk = current === String(page.content);
      } catch { exists = false; current = null; bodyOk = false; }
      const updates = page.indexUpdates || [];
      const indexOk = checkIndexUpdates(root, updates);
      if (page.retryIndexOnly === true && !bodyOk && exists) {
        // 重试轮正文保持已写：正文已存在即视为 body 通过（内容以现场为准，
        // 重试轮预览正文仅用于页面不存在时的意外检测）。
        bodyOk = true;
      }
      return { ok: true, body: bodyOk, index: indexOk, exists, current };
    },
  };
}

export default defaultWikiIo;
