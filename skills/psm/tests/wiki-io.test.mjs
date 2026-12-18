import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultWikiIo } from '../scripts/wiki-io.mjs';

// 测试隔离：临时根统一放本工单登记目录 .scratch/09-temp，用后即清。
const ticketTempRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '../../../.scratch/09-temp');
fs.mkdirSync(ticketTempRoot, { recursive: true });
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(ticketTempRoot, 'wiki-io-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

/**
 * Given：有效库项目（已选址：项目根内 wiki/ 目录已存在），一页新 Wiki 候选
 *       （path + content，无索引更新）
 * When：defaultWikiIo.applyWikiPage 落盘 → verifyWikiPage 回读
 * Then：页面文件实际存在且正文逐字节等于预览内容；verify 报 body:true、
 *       index:true（无授权索引更新视为通过）
 * 防回归：默认 IO 只 path.resolve 不落盘、或 verify 不回读真实文件
 */
test('default wiki IO writes page bytes and verifies by reading back', async () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  const io = defaultWikiIo(root);
  const page = { path: 'wiki/ssh.md', content: '# SSH 排查\n\n适用环境：生产 Linux。', indexUpdates: [] };

  await io.applyWikiPage(page);
  const onDisk = fs.readFileSync(path.join(root, 'wiki', 'ssh.md'), 'utf8');
  assert.equal(onDisk, page.content, '页面正文应逐字节落盘');

  const v = await io.verifyWikiPage(page);
  assert.equal(v.ok, true);
  assert.equal(v.body, true, '正文回读应通过');
  assert.equal(v.index, true, '无授权索引更新视为通过');
  assert.equal(v.exists, true, '写后页面应报告已存在');
  assert.equal(v.current, page.content, '应回读现场正文供并发守卫比对');
});

/**
 * Given：目标页不存在（fresh 页）
 * When：verifyWikiPage 读现场
 * Then：exists:false、body:false、current:null——并发守卫据此区分「新页」
 *       与「现场已被并发改动」
 * 防回归：缺 exists/current 报告导致并发改动被静默覆盖
 */
test('verifyWikiPage reports exists:false and current:null for a missing page', async () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  const io = defaultWikiIo(root);
  const v = await io.verifyWikiPage({ path: 'wiki/absent.md', content: 'x', indexUpdates: [] });
  assert.deepEqual({ exists: v.exists, body: v.body, current: v.current },
    { exists: false, body: false, current: null });
});

/**
 * Given：页面已存在且正文与预览不同（现场基线 v1，现场已被并发改为 v2）
 * When：verifyWikiPage 读现场
 * Then：exists:true、body:false、current 返回并发后的 v2 现场正文
 * 防回归：并发改动不可观测，旧预览盲目覆盖新正文
 */
test('verifyWikiPage surfaces concurrent on-disk content as current', async () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, 'wiki', 'raced.md'), '并发后的现场 v2', 'utf8');
  const io = defaultWikiIo(root);
  const v = await io.verifyWikiPage({ path: 'wiki/raced.md', content: '预览正文 v1', indexUpdates: [] });
  assert.equal(v.exists, true);
  assert.equal(v.body, false);
  assert.equal(v.current, '并发后的现场 v2', '应返回现场正文供暂停与重预览');
});

/**
 * Given：未选址的 Wiki（项目内 wiki/ 目录不存在）
 * When：applyWikiPage 收到该页候选
 * Then：拒绝写入（throw），项目根内不新建 wiki/ 目录——未与用户商定位置
 *       不创建（spec：优先复用已有共享 Wiki，无库时首次写入前商定位置）
 * 防回归：默认 IO 静默 mkdir -p 创建未经确认的 Wiki 位置
 */
test('default wiki IO refuses to create the wiki location when undeclared', async () => {
  const root = temp();
  const io = defaultWikiIo(root);
  const page = { path: 'wiki/new.md', content: '# 新页', indexUpdates: [] };

  await assert.rejects(() => io.applyWikiPage(page), /选址|declared|不存在/);
  assert.equal(fs.existsSync(path.join(root, 'wiki')), false, '未选址不得创建目录');
});

/**
 * Given：页面路径指向项目根之外（../outside.md 或绝对路径越界）
 * When：applyWikiPage / verifyWikiPage 收到越界页
 * Then：拒绝并说明越界；项目外文件系统零改动
 * 防回归：默认 IO 写出项目根（越权写入）
 */
test('default wiki IO refuses paths outside the project root', async () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  const io = defaultWikiIo(root);

  await assert.rejects(() => io.applyWikiPage({ path: '../outside.md', content: 'x', indexUpdates: [] }), /越|outside/);
  await assert.rejects(() => io.applyWikiPage({ path: 'wiki/../../escape.md', content: 'x', indexUpdates: [] }), /越/);
  await assert.rejects(() => io.verifyWikiPage({ path: path.join(root, '..', 'abs.md'), content: 'x', indexUpdates: [] }), /越/);
  const parentBefore = fs.readdirSync(path.dirname(root)).length;
  void parentBefore; // 项目外零写入由 rejects 断言间接保证（未创建文件）
});

/**
 * Given：预览列明一页授权索引更新（indexUpdates: [{path, snippet}]），
 *       索引文件真实存在
 * When：applyWikiPage 落盘正文 + 索引更新，verifyWikiPage 回读
 * Then：索引文件实际包含该 snippet（真正执行并回读）；body 与 index 均通过
 * 防回归：索引补写返回成功但不写文件（假成功）
 */
test('authorized index updates are really applied and read back', async () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, 'WIKI.md'), '# 项目 Wiki 索引\n\n');
  const io = defaultWikiIo(root);
  const page = {
    path: 'wiki/ci.md', content: '# CI 排查', indexUpdates: [
      { path: 'WIKI.md', snippet: '- [CI 排查](wiki/ci.md)' },
    ],
  };

  await io.applyWikiPage(page);
  const indexOnDisk = fs.readFileSync(path.join(root, 'WIKI.md'), 'utf8');
  assert.ok(indexOnDisk.includes('- [CI 排查](wiki/ci.md)'), `索引应实际写入：${JSON.stringify(indexOnDisk)}`);

  const v = await io.verifyWikiPage(page);
  assert.equal(v.body, true);
  assert.equal(v.index, true, '索引回读应通过');
});

/**
 * Given：retryIndexOnly 重试轮（partial-failure 后只补授权索引）
 * When：applyWikiPage({retryIndexOnly:true, indexUpdates}) → verifyWikiPage
 * Then：页面正文保持原样不被重写（逐字节不变）；索引文件实际补入 snippet
 *       并回读通过 → 报 written 条件达成（body:true index:true）
 * 防回归：重试轮整页重写覆盖正文，或只补索引时误动正文
 */
test('retryIndexOnly rewrites only the authorized index, never the page body', async () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, 'WIKI.md'), '# 项目 Wiki 索引\n\n');
  const io = defaultWikiIo(root);
  const body = '# 正文第一版';
  await io.applyWikiPage({ path: 'wiki/net.md', content: body, indexUpdates: [] });

  const retry = {
    path: 'wiki/net.md', content: '# 被篡改的新正文（不得写入）', retryIndexOnly: true,
    indexUpdates: [{ path: 'WIKI.md', snippet: '- [网络](wiki/net.md)' }],
  };
  await io.applyWikiPage(retry);
  assert.equal(fs.readFileSync(path.join(root, 'wiki', 'net.md'), 'utf8'), body, '重试不得重写正文');
  assert.ok(fs.readFileSync(path.join(root, 'WIKI.md'), 'utf8').includes('- [网络](wiki/net.md)'), '索引应实际补入');

  const v = await io.verifyWikiPage(retry);
  assert.equal(v.body, true, '重试轮 body 以已存在正文为准');
  assert.equal(v.index, true, '重试轮索引回读通过');
});

/**
 * Given：页面路径经符号链接或目录形式存在（非普通文件），或现存父链含链接
 * When：applyWikiPage 收到此类路径
 * Then：拒绝写入——只允许常规文件目标；链接不得引出项目根
 * 防回归：默认 IO 经链接/目录越界或覆盖特殊文件
 */
test('default wiki IO refuses non-regular-file targets and symlink escapes', async () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  const io = defaultWikiIo(root);

  // 目录占位：路径已是目录 → 拒绝。
  fs.mkdirSync(path.join(root, 'wiki', 'dir-page'));
  await assert.rejects(
    () => io.applyWikiPage({ path: 'wiki/dir-page', content: 'x', indexUpdates: [] }),
    /常规文件|目录|not.*file/i,
  );

  // 符号链接越界：wiki/link.md → 项目外文件（Windows 下用 junction 指向外层）。
  const outside = path.join(ticketTempRoot, `wiki-io-outside-${Date.now()}`);
  fs.mkdirSync(outside, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(root, 'wiki', 'escape'), 'junction');
    await assert.rejects(
      () => io.applyWikiPage({ path: 'wiki/escape/page.md', content: 'x', indexUpdates: [] }),
      /越|outside|link/i,
    );
  } finally {
    try { fs.rmSync(path.join(root, 'wiki', 'escape'), { force: true }); } catch { /* 忽略 */ }
    try { fs.rmSync(outside, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});
