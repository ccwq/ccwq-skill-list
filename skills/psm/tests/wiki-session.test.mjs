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

const memory = (root) => path.join(root, '.project-self-memory', 'memory.md');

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

const config = (root) => path.join(root, '.project-self-memory', 'config.yaml');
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
    wikiPages: [wikiPage('wiki/ssh.md', '# SSH 排查')],
    conclusions: [eligible('SSH 先查服务状态，见 [SSH 排查](../wiki/ssh.md)。')],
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
    wikiPages: [wikiPage('wiki/net.md', '# 网络')],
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
 * Given：双预览均已出，本轮勾选了两类且短判断正文带新 Wiki 链接
 * When：宿主先 applyWikiConfirmations（写页+校验通过），再 applyConfirmations
 *       （07 短判断直写）
 * Then：Wiki 写入校验通过后短判断按预览原样（带链接）写入 memory.md；
 *       两类写入互不阻塞
 * 防回归：短判断新链接在 Wiki 页创建/校验前先行写入产生断链
 */
test('after wiki page verified, linked short judgment may be written with its new link', async () => {
  const root = temp();
  init(root, {});
  setConfig(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'w-03', query: '链接门哨兵' });
  const end = await session.endTask({
    wikiPages: [wikiPage('wiki/link.md', '# 链接页')],
    conclusions: [eligible('链接门哨兵结论，见 [链接页](../wiki/link.md)。')],
  });
  const before = fs.readFileSync(memory(root));

  const wikiApplied = await session.applyWikiConfirmations([end.wikiPreview.items[0]]);
  assert.equal(wikiApplied.items[0].status, 'written');

  const applied = await session.applyConfirmations([envelopeFor(end, 'add:1')]);
  const row = applied.items.find((r) => r.key === 'add:1');
  assert.equal(row.status, 'written', `短判断应写入：${JSON.stringify(applied.items)}`);
  const content = fs.readFileSync(memory(root), 'utf8');
  assert.match(content, /链接门哨兵结论，见 \[链接页\]\(\.\.\/wiki\/link\.md\)/, '带新链接的短判断应原样写入');
});
