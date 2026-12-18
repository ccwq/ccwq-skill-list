// 工单 13：固定根 Wiki（spec §0.1/§3.1/§4）。
// 切片 B 的窄红：库门禁把正常 wiki/ 目录当成「来源不明」；召回定位仍探测
// 共享索引与声明入口，而不是只查固定根 .project-self-memory/wiki/index.md。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-wikiroot-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

const cliEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');

function runCli(args, cwd) {
  return execFileSync(process.execPath, [cliEntry, ...args], { encoding: 'utf8', cwd, windowsHide: true });
}

function initProject(root) {
  runCli(['init', '--no-gitignore', '--project-root', root]);
}

/**
 * Given：有效库（init 完成），库目录下存在正常 wiki/ 目录（含 index.md 与主题页）
 * When：library-status 只读判定
 * Then：state=valid 且 unknown_entries 不含 wiki——正常 wiki/ 是有效库的可选目录，
 *       不被当作不明文件；核心缺失、损坏与真正不明条目仍按原门禁处理
 * 防回归：把固定根 wiki/ 判成来源不明，导致有效库被压级为半初始化（spec §3.1）
 */
test('library gate treats wiki/ directory as optional, not unknown', () => {
  const root = temp();
  initProject(root);
  fs.mkdirSync(path.join(root, '.project-self-memory', 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, '.project-self-memory', 'wiki', 'index.md'), '# Wiki 索引\n');
  fs.writeFileSync(path.join(root, '.project-self-memory', 'wiki', 'ssh.md'), '# SSH 排查\n');

  const status = JSON.parse(runCli(['library-status', '--project-root', root]));

  assert.equal(status.state, 'valid', 'wiki/ 不改变有效库判定');
  assert.equal((status.unknown_entries || []).length, 0, 'wiki/ 不进 unknown_entries');
});

/**
 * Given：有效库，库目录含真正来源不明的条目（stray.bin）
 * When：library-status 只读判定
 * Then：仍按原门禁报半初始化并点名 stray.bin——wiki 豁免不放宽其他不明条目
 * 防回归：为放行 wiki/ 而放宽整个门禁，真不明条目漏判（spec §3.1 后半句）
 */
test('library gate still flags truly unknown entries alongside wiki', () => {
  const root = temp();
  initProject(root);
  fs.mkdirSync(path.join(root, '.project-self-memory', 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, '.project-self-memory', 'wiki', 'index.md'), '# Wiki 索引\n');
  fs.writeFileSync(path.join(root, '.project-self-memory', 'stray.bin'), '不明内容');

  const status = JSON.parse(runCli(['library-status', '--project-root', root]));

  assert.equal(status.state, 'half_initialized', '真不明条目仍压级');
  assert.deepEqual(status.unknown_entries, ['stray.bin'], '只点名 stray.bin，不点名 wiki');
});

/**
 * Given：库缺失（无 .project-self-memory），项目根有独立共享 Wiki（WIKI.md）
 * When：locateWikiIndex 查询
 * Then：返回空数组——固定根唯一自动入口是 <root>/.project-self-memory/wiki/index.md，
 *       不再探测共享 WIKI.md / 项目根 wiki/index.md 等旧位置（spec §0.1）
 * 防回归：召回继续探测共享索引（工单 06 行为，被 §0.1 取代）
 */
test('index location follows fixed root only, not shared entries', async () => {
  const root = temp();
  fs.writeFileSync(path.join(root, 'WIKI.md'), '# 共享索引\n');
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, 'wiki', 'index.md'), '# 项目根 wiki\n');
  const { locateWikiIndex } = await import('../scripts/wiki-recall.mjs');

  const found = locateWikiIndex(root);

  assert.deepEqual(found, [], '共享与项目根旧入口不再被探测');
});

/**
 * Given：库内固定根 wiki/index.md 存在
 * When：locateWikiIndex 查询
 * Then：返回该固定索引真实路径——唯一自动入口
 * 防回归：固定根索引反而不被找到
 */
test('fixed-root wiki index is the sole automatic entry', async () => {
  const root = temp();
  initProject(root);
  const indexFile = path.join(root, '.project-self-memory', 'wiki', 'index.md');
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  fs.writeFileSync(indexFile, '# 固定根 Wiki 索引\n');
  const { locateWikiIndex } = await import('../scripts/wiki-recall.mjs');

  const found = locateWikiIndex(root);

  assert.deepEqual(found, [path.resolve(indexFile)], '固定根索引是唯一自动入口');
});

// —— 主复核三组边界阻断（工单 13 follow-up）——

const { resolveWikiLink } = await import('../scripts/wiki-recall.mjs');

/**
 * Given：目标在项目内但在固定 Wiki 根外（.project-self-memory/notes/page.md），
 *     且调用方误传 allowOutside:true（旧共享接口遗留授权位）
 * When：resolveWikiLink 解析
 * Then：拒绝——原生 Wiki 的词法与物理边界都是固定 Wiki 根，allowOutside
 *     不能绕开它（spec §0.1/§4）
 * 防回归：项目内-Wiki 根外的普通页被当合法 Wiki 页跟随
 */
test('page inside project but outside wiki root is refused even with allowOutside', () => {
  const root = temp();
  initProject(root);
  fs.mkdirSync(path.join(root, '.project-self-memory', 'notes'), { recursive: true });
  fs.writeFileSync(path.join(root, '.project-self-memory', 'notes', 'page.md'), '# 不在 Wiki 根的页\n');

  const r = resolveWikiLink(path.join(root, '.project-self-memory', 'memory.md'), 'notes/page.md', {
    projectRoot: root, allowOutside: true,
  });

  assert.equal(r.followable, false, 'Wiki 根外不跟随');
  assert.match(r.reason, /Wiki 根|wiki 根/, '原因点名固定 Wiki 根边界');
  assert.equal(r.realTarget, null);
});

/**
 * Given：目标经符号链接从库内 wiki/ 逃逸到项目根下另一个目录（物理上仍在项目内
 *     但已离开 Wiki 根物理位置）
 * When：resolveWikiLink 解析
 * Then：拒绝——物理（realpath）Wiki 根包含性同样强制
 * 防回归：只做词法检查，符号链接把读取引出固定根
 */
test('symlink escaping wiki root physically is refused', () => {
  const root = temp();
  initProject(root);
  const wikiDir = path.join(root, '.project-self-memory', 'wiki');
  fs.mkdirSync(wikiDir, { recursive: true });
  const escapeDir = path.join(root, 'docs', 'elsewhere');
  fs.mkdirSync(escapeDir, { recursive: true });
  fs.writeFileSync(path.join(escapeDir, 'outside-root.md'), '# 根外页\n');
  fs.symlinkSync(path.join(escapeDir, 'outside-root.md'), path.join(wikiDir, 'escape.md'));

  const r = resolveWikiLink(path.join(root, '.project-self-memory', 'memory.md'), 'wiki/escape.md', {
    projectRoot: root,
  });

  assert.equal(r.followable, false, '物理越出 Wiki 根不跟随');
  assert.match(r.reason, /Wiki 根|wiki 根/);
  assert.equal(r.realTarget, null);
});

/**
 * Given：目标在物理项目根外（另一临时根），起点是库内 memory.md
 * When：resolveWikiLink 解析
 * Then：拒绝且原因同时覆盖项目包含——即使 allowOutside 传 true 也被 Wiki 根
 *     边界拦下（授权位不再放行任何越根目标）
 * 防回归：物理根外目标在 allowOutside 下被放行
 */
test('target physically outside project root is refused even with allowOutside', () => {
  const root = temp();
  initProject(root);
  const other = temp(); // 项目根外的另一个临时根
  fs.writeFileSync(path.join(other, 'remote-page.md'), '# 根外页\n');

  const r = resolveWikiLink(path.join(root, '.project-self-memory', 'memory.md'), path.join(other, 'remote-page.md'), {
    projectRoot: root, allowOutside: true,
  });

  assert.equal(r.followable, false, '物理根外不跟随');
  assert.equal(r.realTarget, null);
});

/**
 * Given：固定根 wiki/index.md 实际是目录（或符号链接到目录），词法路径正确
 * When：locateWikiIndex 查询
 * Then：返回空数组——索引候选只交付常规文件；不产出目录给宿主当文件读
 * 防回归：locateWikiIndex 只做 realpath+包含性，未核对普通文件
 */
test('locateWikiIndex refuses non-regular-file index', async () => {
  const root = temp();
  initProject(root);
  const indexFile = path.join(root, '.project-self-memory', 'wiki', 'index.md');
  fs.mkdirSync(indexFile, { recursive: true }); // 目录占位，非常规文件
  const { locateWikiIndex } = await import('../scripts/wiki-recall.mjs');

  const found = locateWikiIndex(root);

  assert.deepEqual(found, [], '目录型索引不交付');
});
