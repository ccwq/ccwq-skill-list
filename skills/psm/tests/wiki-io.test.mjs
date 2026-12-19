import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultWikiIo } from '../scripts/wiki-io.mjs';
// 选址感知夹具（工单 14）：固定 Wiki 根跟随统一选址。
import { wikiBase } from './helpers/data-base.mjs';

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

const wikiRoot = (root) => wikiBase(root);
const pageIndex = (root) => path.join(wikiRoot(root), 'index.md');

/**
 * Given：有效库项目（首次确认前无任何 wiki/ 目录与索引），一页 Wiki 候选
 *       （path + content + 一条指向固定索引 index.md 的授权索引更新）
 * When：defaultWikiIo.applyWikiPage 首次确认写入（工单 09 原生 Wiki：固定根
 *       .project-self-memory/wiki/，索引固定 index.md）
 * Then：固定根目录与 index.md 由该次写入创建；页面逐字节落盘；索引 snippet
 *       真实写进 index.md 并回读命中；verifyWikiPage 报 body:true index:true
 * 防回归：默认 IO 只 resolve 不落盘，或索引假成功；固定根不是项目根
 */
test('first confirmed write creates fixed wiki root, index and page, then reads back', async () => {
  const root = temp();
  assert.equal(fs.existsSync(wikiRoot(root)), false, '首次确认前固定 Wiki 根不得存在');
  const io = defaultWikiIo(root);
  const page = {
    path: 'ssh-runbook.md', content: '# SSH 排查\n\n适用环境：生产 Linux。',
    indexUpdates: [{ path: 'index.md', snippet: '- [SSH 排查](ssh-runbook.md)' }],
  };

  await io.applyWikiPage(page);

  const onDisk = fs.readFileSync(path.join(wikiRoot(root), 'ssh-runbook.md'), 'utf8');
  assert.equal(onDisk, page.content, '页面正文应逐字节落盘');
  const indexOnDisk = fs.readFileSync(pageIndex(root), 'utf8');
  assert.ok(indexOnDisk.includes('- [SSH 排查](ssh-runbook.md)'), `索引应真实落盘：${JSON.stringify(indexOnDisk)}`);

  const v = await io.verifyWikiPage(page);
  assert.equal(v.ok, true);
  assert.equal(v.body, true, '正文回读应通过');
  assert.equal(v.index, true, '索引回读应通过');
  assert.equal(v.exists, true);
  assert.equal(v.current, page.content, '应回读现场正文供并发守卫比对');
});

/**
 * Given：同一固定根，第二页确认写入（目录与索引已存在）
 * When：applyWikiPage 再写一页并带索引更新
 * Then：不重复建索引头、不覆盖既有索引内容；snippet 追加且已存在时不重复
 * 防回归：第二次写入重建索引抹掉既有条目
 */
test('second confirmed page appends to the existing index without recreating it', async () => {
  const root = temp();
  const io = defaultWikiIo(root);
  await io.applyWikiPage({
    path: 'a.md', content: '# A', indexUpdates: [{ path: 'index.md', snippet: '- [A](a.md)' }],
  });
  const afterFirst = fs.readFileSync(pageIndex(root), 'utf8');

  await io.applyWikiPage({
    path: 'b.md', content: '# B', indexUpdates: [{ path: 'index.md', snippet: '- [A](a.md)' }],
  });
  const afterSecond = fs.readFileSync(pageIndex(root), 'utf8');
  assert.equal(afterSecond, afterFirst, '重复 snippet 不得重复追加');
  await io.applyWikiPage({
    path: 'c.md', content: '# C', indexUpdates: [{ path: 'index.md', snippet: '- [C](c.md)' }],
  });
  const afterThird = fs.readFileSync(pageIndex(root), 'utf8');
  assert.ok(afterThird.includes('- [A](a.md)'), '既有索引条目保留');
  assert.ok(afterThird.includes('- [C](c.md)'), '新条目追加');
});

/**
 * Given：未发生任何确认写入（或确认名单为空、只出预览）
 * When：构造 IO、verifyWikiPage 读不存在的页、空确认 applyWikiConfirmations
 * Then：固定根目录与 index.md 均不被创建——预览/校验/未确认零创建
 *       （spec §3.1：预览、帮助、任务开始、接入、拒绝或只选短判断均不得创建）
 * 防回归：读路径或预览路径隐式创建 Wiki 目录/索引
 */
test('no wiki directory or index is created without a confirmed page write', async () => {
  const root = temp();
  const io = defaultWikiIo(root);
  const v = await io.verifyWikiPage({ path: 'absent.md', content: 'x', indexUpdates: [] });
  assert.deepEqual({ exists: v.exists, body: v.body, current: v.current },
    { exists: false, body: false, current: null });
  assert.equal(fs.existsSync(wikiRoot(root)), false, '只读校验不得创建固定根');

  // applyIndexUpdates 的索引路径同样不得在无确认写入时创建（由 verify 只读保证）。
  await io.verifyWikiPage({ path: 'x.md', content: 'x', indexUpdates: [{ path: 'index.md', snippet: 'y' }] });
  assert.equal(fs.existsSync(pageIndex(root)), false, '只读校验不得创建索引');
});

/**
 * Given：页面路径指向固定 Wiki 根之外（../、绝对路径、多层穿越）
 * When：applyWikiPage / verifyWikiPage 收到越界页
 * Then：拒绝并说明越界；项目内除固定根外零写入
 * 防回归：默认 IO 写出固定 Wiki 根（越权写入记忆库其他文件）
 */
test('default wiki IO refuses paths outside the fixed wiki root', async () => {
  const root = temp();
  const io = defaultWikiIo(root);

  await assert.rejects(() => io.applyWikiPage({ path: '../outside.md', content: 'x', indexUpdates: [] }), /越/);
  await assert.rejects(() => io.applyWikiPage({ path: 'sub/../../escape.md', content: 'x', indexUpdates: [] }), /越/);
  await assert.rejects(() => io.applyWikiPage({ path: path.join(root, 'abs.md'), content: 'x', indexUpdates: [] }), /越/);
  // 索引更新同样限固定根内。
  await assert.rejects(() => io.applyWikiPage({
    path: 'ok.md', content: 'x', indexUpdates: [{ path: '../memory.md', snippet: 'hijack' }],
  }), /越/);
  assert.equal(fs.existsSync(wikiRoot(root)), false, '全部拒绝后固定根也不得被创建');
});

/**
 * Given：retryIndexOnly 重试轮（partial-failure 后只补授权索引）
 * When：applyWikiPage({retryIndexOnly:true, indexUpdates}) → verifyWikiPage
 * Then：页面正文保持原样不被重写（逐字节不变）；索引文件实际补入 snippet
 *       并回读通过 → body:true index:true
 * 防回归：重试轮整页重写覆盖正文，或索引补写假成功
 */
test('retryIndexOnly rewrites only the authorized index, never the page body', async () => {
  const root = temp();
  const io = defaultWikiIo(root);
  const body = '# 正文第一版';
  await io.applyWikiPage({ path: 'net.md', content: body, indexUpdates: [] });

  const retry = {
    path: 'net.md', content: body, retryIndexOnly: true,
    indexUpdates: [{ path: 'index.md', snippet: '- [网络](net.md)' }],
  };
  await io.applyWikiPage(retry);
  assert.equal(fs.readFileSync(path.join(wikiRoot(root), 'net.md'), 'utf8'), body, '重试不得重写正文');
  assert.ok(fs.readFileSync(pageIndex(root), 'utf8').includes('- [网络](net.md)'), '索引应实际补入');

  const v = await io.verifyWikiPage(retry);
  assert.equal(v.body, true, '重试轮正文仍须吻合已批准内容');
  assert.equal(v.index, true, '重试轮索引回读通过');
});

// Given：首次写入后，另一任务更改了正文，该版本未获本轮确认。
// When：用原正文和原索引条目请求只补索引。
// Then：停止并要求重新预览，既不覆盖新正文，也不追加索引。
test('index retry refuses to link a page changed after approval', async () => {
  const root = temp();
  const io = defaultWikiIo(root);
  const bodyPath = path.join(wikiRoot(root), 'net.md');
  await io.applyWikiPage({ path: 'net.md', content: '# 已批准', indexUpdates: [] });
  fs.writeFileSync(bodyPath, '# 未批准的新正文');
  await assert.rejects(() => io.applyWikiPage({
    path: 'net.md', content: '# 已批准', retryIndexOnly: true,
    indexUpdates: [{ path: 'index.md', snippet: '- [网络](net.md)' }],
  }), /正文与批准内容不符/);
  assert.equal(fs.readFileSync(bodyPath, 'utf8'), '# 未批准的新正文');
  assert.equal(fs.existsSync(pageIndex(root)), false);
});

/**
 * Given：固定根内路径经符号链接/junction 引出根外，或目标为目录
 * When：applyWikiPage 收到此类路径
 * Then：拒绝写入——最近现存父链 realpath 物理包含性核对固定根；只允许
 *       常规文件目标
 * 防回归：默认 IO 经链接/目录越界或覆盖特殊文件
 */
test('default wiki IO refuses non-regular-file targets and symlink escapes', async () => {
  const root = temp();
  fs.mkdirSync(wikiRoot(root), { recursive: true });
  const io = defaultWikiIo(root);

  // 目录占位：路径已是目录 → 拒绝。
  fs.mkdirSync(path.join(wikiRoot(root), 'dir-page'));
  await assert.rejects(
    () => io.applyWikiPage({ path: 'dir-page', content: 'x', indexUpdates: [] }),
    /常规文件|目录|not.*file/i,
  );

  // junction 越界：wiki/escape → 根外目录。
  const outside = path.join(ticketTempRoot, `wiki-io-outside-${Date.now()}`);
  fs.mkdirSync(outside, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(wikiRoot(root), 'escape'), 'junction');
    await assert.rejects(
      () => io.applyWikiPage({ path: 'escape/page.md', content: 'x', indexUpdates: [] }),
      /越|outside|link/i,
    );
  } finally {
    try { fs.rmSync(path.join(wikiRoot(root), 'escape'), { force: true }); } catch { /* 忽略 */ }
    try { fs.rmSync(outside, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});
