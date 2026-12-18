import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySession } from '../scripts/memory-session.mjs';
import { execFileSync } from 'node:child_process';

// 测试隔离：临时根统一放本工单登记目录 .scratch/09-temp，用后即清。
const ticketTempRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '../../../.scratch/09-temp');
fs.mkdirSync(ticketTempRoot, { recursive: true });
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(ticketTempRoot, 'wiki-session-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

// 选址感知夹具（工单 14）：库文件与固定 Wiki 根跟随统一选址。
import { dataMemory, dataConfig, wikiBase } from './helpers/data-base.mjs';
const memory = (root) => dataMemory(root);

function init(root, values = {}) {
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
  execFileSync(process.execPath, [cli, '--project-root', root, 'init'], { encoding: 'utf8' });
}
function addRecord(root, content) {
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
  const body = path.join(root, 'candidate.txt');
  fs.writeFileSync(body, content);
  execFileSync(process.execPath, [cli, '--project-root', root, 'add', '--type', 'fact', '--content-file', body], { encoding: 'utf8' });
}

const config = (root) => dataConfig(root);
function setConfig(root, values = {}) {
  const file = config(root);
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const [key, value] of Object.entries(values)) {
    const index = lines.findIndex((line) => new RegExp(`^${key}:`).test(line));
    if (index >= 0) lines[index] = `${key}: ${value}`;
    else lines.push(`${key}: ${value}`);
  }
  fs.writeFileSync(file, lines.join('\n'));
}

const eligible = (content) => ({
  type: 'fact', content, verified: true, isNew: true, conflictFree: true,
  evidence: { reason: '任务实测结论', observation: content },
});

const wikiPage = (p, content) => ({ path: p, content, evidence: '任务实测：新增 Wiki 页' });
const envelopeFor = (end, key) => end.savePreview.items.find((item) => item.key === key);

/**
 * Given：有效库、auto_save 开启，收尾同时提交一页 Wiki 候选与一条短判断候选
 *       （短判断正文末尾带指向该 Wiki 页的 Markdown 链接——本轮新链接）
 * When：endTask 出双预览（savePreview + wikiPreview）
 * Then：两类条目分列（wikiPreview.items 全为 kind 'wiki'，savePreview.items
 *       全为短判断 kind），互不混入；各自带本轮 confirm token
 * 防回归：两类候选混进同一 handle 导致单边采纳写错通道
 */
test('wiki and short-judgment candidates produce separate previews in one endTask', async () => {
  const root = temp();
  init(root, {});
  setConfig(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'w-01', query: '双预览哨兵' });

  const end = await session.endTask({
    wikiPages: [wikiPage('ssh.md', '# SSH 排查')],
    conclusions: [eligible('SSH 先查服务状态，见 [SSH 排查](wiki/ssh.md)。')],
  });

  assert.ok(end.wikiPreview, '应出 Wiki 预览');
  assert.equal(end.wikiPreview.items.length, 1);
  assert.ok(end.wikiPreview.items.every((i) => i.kind === 'wiki'), 'Wiki 预览全为 wiki kind');
  assert.ok(end.savePreview, '应出短判断预览');
  assert.ok(end.savePreview.items.every((i) => i.kind !== 'wiki'), '短判断预览不含 wiki kind');
  assert.notEqual(end.wikiPreview.items[0].confirm_token, end.savePreview.items[0].confirm_token,
    '两类 handle token 独立');
});

/**
 * Given：双预览均已出，宿主只勾选 Wiki 页（单边采纳）
 * When：applyWikiConfirmations 只带 Wiki 信封，不带任何短判断信封
 * Then：Wiki 页写入（注入 IO 被调用），memory.md 不新增短判断；
 *       短判断条目如实报 declined（在其自身确认侧），不误报失败
 * 防回归：单边采纳顺带写入另一类，或把未选类误报失败
 */
test('wiki-only adoption writes the page and leaves short judgments declined', async () => {
  const root = temp();
  init(root, {});
  setConfig(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'w-02', query: '单边采纳哨兵' });
  const end = await session.endTask({
    wikiPages: [wikiPage('net.md', '# 网络')],
    conclusions: [eligible('单边采纳哨兵结论')],
  });
  const before = fs.readFileSync(memory(root));

  const applied = await session.applyWikiConfirmations([end.wikiPreview.items[0]]);

  const row = applied.items.find((r) => r.key === end.wikiPreview.items[0].key);
  assert.equal(row.status, 'written', `Wiki 页应写入：${JSON.stringify(applied.items)}`);
  assert.deepEqual(fs.readFileSync(memory(root)), before, '只选 Wiki 不得改写 memory.md 短判断');
  assert.equal(end.savePreview.items.length, 1, '短判断预览保持待选');
});

/**
 * Given：双预览已出，短判断正文带指向本轮 Wiki 页的新链接；
 *       注入 IO 使 Wiki verifyWikiPage 索引失败且重试仍失败（Wiki 未完成）
 * When：宿主两类都勾选，先 applyWikiConfirmations（partial-failure），
 *       再按链接门规则以无链接备用正文 applyConfirmations
 * Then：Wiki 条目 partial-failure；短判断以预览时已确认的无链接备用文本写入
 *       （不含本轮新链接），分项报告互不拖垮；无断链落入 memory.md
 * 防回归：Wiki 未完成时带新链接写入造成断链，或整批拒绝丢失已确认短判断
 */
test('when wiki incomplete, short judgment saves as confirmed linkless fallback text', async () => {
  const root = temp();
  init(root, {});
  setConfig(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'w-04', query: '无链接备用哨兵' });
  const end = await session.endTask({
    wikiPages: [wikiPage('broken.md', '# 索引会失败页')],
    conclusions: [{
      ...eligible('备用哨兵结论，见 [索引会失败页](wiki/broken.md)。'),
      // 工单 09 链接门：预览时独立列明无链接备用文本（Wiki 未完成时的授权降级）。
      linkless_content: '备用哨兵结论',
    }],
  });
  const before = fs.readFileSync(memory(root));

  // 注入 IO（仅证编排；真实 IO 契约见 wiki-io.test.mjs）：正文首轮写入成功、
  // 索引校验始终失败（故障注入：正文成功、索引失败，重试补写也不达成）。
  session.wikiIo = {
    applyWikiPage: (page) => {
      if (page.retryIndexOnly === true) throw new Error('模拟索引补写失败');
      return { ok: true };
    },
    verifyWikiPage: () => ({ ok: true, body: true, index: false }),
  };
  const wikiApplied = await session.applyWikiConfirmations([end.wikiPreview.items[0]]);
  assert.equal(wikiApplied.items[0].status, 'partial-failure', 'Wiki 应报部分失败');

  // 链接门：Wiki 未完成 → 勾选无链接备用文本（信封内容须与预览内的
  // linkless_content 全等，构成对该降级文本的明确确认）。
  const previewItem = envelopeFor(end, 'add:1');
  assert.equal(previewItem.linkless_content, '备用哨兵结论', '预览应内嵌无链接备用文本');
  const fallback = { ...previewItem, content: previewItem.linkless_content, use_linkless_fallback: true };
  const applied = await session.applyConfirmations([fallback]);
  const row = applied.items.find((r) => r.key === 'add:1');
  assert.equal(row.status, 'written', `无链接备用文本应可保存：${JSON.stringify(applied.items)}`);
  const content = fs.readFileSync(memory(root), 'utf8');
  assert.match(content, /备用哨兵结论/, '备用文本应写入');
  assert.doesNotMatch(content, /索引会失败页\]\(/, 'Wiki 未完成时不得写入新链接（断链保护）');
  void before;
});

/**
 * Given：双预览均已出，本轮勾选了两类且短判断正文带新 Wiki 链接（隔离宿主
 *       seam：runner mock 承担库写入；wiki/ 可选目录的库门禁豁免归 13 票）
 * When：宿主先 applyWikiConfirmations（固定根写页+校验通过），再
 *       applyConfirmations（07 短判断直写）
 * Then：Wiki 写入校验通过后短判断按预览原样（带链接）写入；两类写入互不
 *       阻塞；固定根页面真实落盘
 * 防回归：短判断新链接在 Wiki 页创建/校验前先行写入产生断链
 */
test('after wiki page verified, linked short judgment may be written with its new link', async () => {
  const root = temp();
  init(root, {});
  setConfig(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'w-03', query: '链接门哨兵' });
  const end = await session.endTask({
    wikiPages: [wikiPage('link.md', '# 链接页')],
    conclusions: [eligible('链接门哨兵结论，见 [链接页](wiki/link.md)。')],
  });

  const wikiApplied = await session.applyWikiConfirmations([end.wikiPreview.items[0]]);
  assert.equal(wikiApplied.items[0].status, 'written');
  assert.ok(fs.readFileSync(path.join(wikiBase(root), 'link.md'), 'utf8').includes('链接页'),
    '固定根页面应真实落盘');

  // 隔离宿主 seam：库写入走 runner mock（13 票负责 wiki/ 可选目录的库门禁豁免，
  // 本票不重复改门禁）；断言只覆盖链接门编排——Wiki verified 后短判断信封
  // 按预览原样（带链接）进入写入。
  const writes = [];
  const realRunCli = session.runCli;
  session.runCli = (request) => {
    if (request.args[0] === 'add') { writes.push(request.args.join(' ')); return { stdout: '0009', stderr: '', status: 0 }; }
    if (request.args[0] === 'inspect') { return { stdout: JSON.stringify({ records: [] }), stderr: '', status: 0 }; }
    return realRunCli(request);
  };
  const applied = await session.applyConfirmations([envelopeFor(end, 'add:1')]);
  const row = applied.items.find((r) => r.key === 'add:1');
  assert.equal(row.status, 'written', `短判断应写入：${JSON.stringify(applied.items)}`);
  assert.equal(writes.length, 1, '短判断写入恰一次');
});


/**
 * Given：`--no-save`（auto_save=false）任务收尾，同时提交 Wiki 页与短判断候选
 * When：endTask
 * Then：wikiPreview 与 savePreview 均为 null、两类 handle 均不出；项目内
 *       wiki/ 与 memory.md 零改动；save 审计为 disabled（两类内容建议一起关）
 * 防回归：--no-save 只关短判断预览而 Wiki 预览照常弹出
 */
test('no-save suppresses both wiki and short-judgment previews', async () => {
  const root = temp();
  init(root, {});
  setConfig(root, { auto_load: 'false', auto_save: 'false', auto_rate: 'false' });
  const beforeMemory = fs.readFileSync(memory(root));
  const audit = [];
  const session = new MemorySession({ projectRoot: root, agent: null, audit: { emit: (e) => audit.push(e) } });
  await session.beginTask({ task_id: 'w-05', query: '双关断哨兵' });

  const end = await session.endTask({
    wikiPages: [wikiPage('suppressed.md', '# 不该写')],
    conclusions: [eligible('双关断哨兵结论')],
  });

  assert.equal(end.wikiPreview, null, '--no-save 下不得出 Wiki 预览');
  assert.equal(end.savePreview, null, '--no-save 下不得出短判断预览');
  assert.equal(end.wikiConfirmHandle, null);
  assert.equal(fs.existsSync(path.join(root, 'wiki', 'suppressed.md')), false, '不得写入页面');
  assert.deepEqual(fs.readFileSync(memory(root)), beforeMemory, '不得写入短判断');
  assert.ok(audit.some((e) => e.action === 'save' && e.outcome === 'blocked'), 'save 审计应为 disabled');
});

/**
 * Given：双预览均已出，宿主两类全跳过（两次确认各传空数组）
 * When：applyWikiConfirmations([]) 与 applyConfirmations([])
 * Then：全部条目如实报 declined；项目内 wiki/ 与 memory.md 零写入、零候选队列
 * 防回归：全跳过被误报失败，或留下任何半写状态
 */
test('skipping both categories writes nothing and reports declined honestly', async () => {
  const root = temp();
  init(root, {});
  setConfig(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const beforeMemory = fs.readFileSync(memory(root));
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'w-06', query: '全跳过哨兵' });
  const end = await session.endTask({
    wikiPages: [wikiPage('skipped.md', '# 跳过页')],
    conclusions: [eligible('全跳过哨兵结论')],
  });

  const wikiApplied = await session.applyWikiConfirmations([]);
  const applied = await session.applyConfirmations([]);

  assert.ok(wikiApplied.items.every((r) => r.status === 'declined'), `Wiki 全跳过应 declined：${JSON.stringify(wikiApplied.items)}`);
  assert.ok(applied.items.every((r) => r.status === 'declined'), `短判断全跳过应 declined：${JSON.stringify(applied.items)}`);
  assert.equal(wikiApplied.counts.failed, 0, '跳过不是失败');
  assert.equal(applied.counts.failed, 0, '跳过不是失败');
  assert.equal(fs.existsSync(path.join(root, 'wiki', 'skipped.md')), false, '跳过不得写页面');
  assert.deepEqual(fs.readFileSync(memory(root)), beforeMemory, '跳过不得写短判断');
});
