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
import fs from 'node:fs';
import path from 'node:path';
import { selectDataRoot } from './data-root.mjs';

/** 短判断末尾的 Markdown 链接语法：[text](target)，容忍尾部标点与空白。 */
const MD_LINK = /\[([^\]]+)\]\(([^)\s]+)\)(?:[。.!?！？,，;；:\s]*)$/;

/**
 * 提取短判断末尾至多一个 Markdown 链接。
 * 返回 { link, text, remainder } 或 null（无链接）。
 */
export function extractWikiLink(content) {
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
 * 统一选址：新库 .psm/wiki/，沿用旧库 .project-self-memory/wiki/）
 * 内，且同时落在项目根内。allowOutside 仅保留兼容签名，不再放行任何
 * 越出 Wiki 根或项目根的目标——原生 Wiki 边界不可被调用方授权绕开。
 * 返回 { followable, reason, realTarget, insideProject }；不可跟随
 * 时 followable=false，realTarget 恒为 null。
 */
export function resolveWikiLink(memoryPath, link, options = {}) {
  const base = path.dirname(path.resolve(String(memoryPath || '')));
  const raw = String(link ?? '').trim();

  // 远程目标（含协议前缀与协议相对 //host）一律不本地解析，须显式授权。
  const remote = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) || raw.startsWith('//');
  if (remote) {
    return { followable: false, reason: '远程 Wiki 链接未经授权，不跟随；请改用项目内索引。', realTarget: null, insideProject: false };
  }

  const projectRootResolved = path.resolve(options.projectRoot || base);
  // 固定 Wiki 根（工单 13/14）：跟随统一选址——新库 .psm/wiki/，沿用旧库
  // .project-self-memory/wiki/；词法包含性基准。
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
export function resolveAlternatePage(memoryPath, entries, { projectRoot } = {}) {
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
export function buildWikiRecall({ memoryPath, records, projectRoot, need = 'short', allowOutside = false, skipped = false, declaredEntry = null } = {}) {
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
    const superseded = safeRead(resolution.realTarget).match(/被\s*\[([^\]]+)\]\(([^)]+)\)\s*取代/);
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
 * `<projectRoot>/.project-self-memory/wiki/index.md`。候选按真实路径交付前
 * 核对物理包含（项目根与固定 Wiki 根）并确认是常规文件；目录、符号链接到
 * 目录等非常规条目不交付。不再探测项目声明入口、共享 WIKI.md 等旧位置；
 * 不扫整库。返回按优先级排序的候选真实路径数组（至多一个）。
 */
export function locateWikiIndex(projectRoot, { memoryDir, declaredEntry } = {}) {
  const root = path.resolve(projectRoot || process.cwd());
  // 固定 Wiki 根跟随统一选址（工单 14）：新库 .psm/wiki/，沿用旧库
  // .project-self-memory/wiki/。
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
