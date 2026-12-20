// 选址感知夹具（工单 14）：库文件跟随统一选址。
import { dataBase } from './helpers/data-base.mjs';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySession } from '../scripts/memory-session.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
const run = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8' });
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-confirm-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});
const memory = (root) => path.join(dataBase(root), 'memory.md');
const cacheFile = (root) => path.join(dataBase(root), 'cache.jsonl');

function init(root, values = {}) {
  run(root, 'init');
  const file = path.join(dataBase(root), 'config.yaml');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const [key, value] of Object.entries(values)) {
    const index = lines.findIndex((line) => new RegExp(`^${key}:`).test(line));
    if (index >= 0) lines[index] = `${key}: ${value}`;
    else lines.push(`${key}: ${value}`);
  }
  fs.writeFileSync(file, lines.join('\n'));
}

function addRecord(root, content) {
  const body = path.join(root, 'candidate.txt');
  fs.writeFileSync(body, content);
  run(root, 'add', '--type', 'fact', '--content-file', body);
}

const config = (root) => path.join(dataBase(root), 'config.yaml');

function auditLog() {
  const events = [];
  return { events, emit: (event) => events.push(event) };
}

const eligible = (content) => ({
  type: 'fact', content, verified: true, isNew: true, conflictFree: true,
  evidence: { reason: '任务实测结论', observation: content },
});

const envelopeFor = (end, key) => end.savePreview.items.find((item) => item.key === key);

/**
 * Given：有效库且 auto_save 开启，任务收尾提交一条合格短判断候选（未显式确认）
 * When：endTask 只收到 proposal，没有任何 confirm 选择
 * Then：结果给出含差异与依据的保存预览；memory.md 与 cache.jsonl 均不变，cache 无候选
 * 防回归：收尾把内容候选自动暂存进 cache 队列（旧语义），未经确认即产生待处理队列
 */
test('endTask proposes eligible content without writing memory or cache until confirmed', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const before = fs.readFileSync(memory(root));
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-01', query: 'CONFIRM_PREVIEW_SENTINEL' });

  const end = await session.endTask({ conclusions: [eligible('CONFIRM_PREVIEW_SENTINEL_07a1')] });

  assert.ok(end.savePreview, 'endTask 应给出保存预览');
  assert.equal(end.savePreview.items.length, 1, '合格候选应出现在预览中');
  assert.match(JSON.stringify(end.savePreview.items[0]), /CONFIRM_PREVIEW_SENTINEL_07a1/);
  assert.ok(end.savePreview.items[0].evidence, '预览条目应带依据');
  assert.ok(end.savePreview.items[0].confirm_token, '预览条目应内嵌确认 token');
  assert.deepEqual(fs.readFileSync(memory(root)), before, '未确认不得改写 memory.md');
  assert.equal(fs.existsSync(cacheFile(root)), false, '未确认不得创建 cache.jsonl');
  const cached = JSON.parse(run(root, 'cache', 'list'));
  assert.equal(cached.count, 0, '不得产生候选队列');
});

/**
 * Given：收尾预览含一条合格短判断
 * When：宿主勾选该条并调用 applyConfirmations
 * Then：memory.md 实际新增该记录，结果为 written；cache 仍为零条目
 * 防回归：确认后仍走暂存队列，或确认后仍未写入
 */
test('confirmed item is written directly to memory without cache queue', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-02', query: 'CONFIRM_WRITE_SENTINEL' });
  const end = await session.endTask({ conclusions: [eligible('CONFIRM_WRITE_SENTINEL_07b2 直写结论')] });

  const applied = await session.applyConfirmations([
    { ...envelopeFor(end, 'add:1'), standalone_confirmed: false },
  ]);

  const row = applied.items.find((row) => row.key === 'add:1');
  assert.equal(row.status, 'written', `确认项应写入：${JSON.stringify(row)}`);
  const content = fs.readFileSync(memory(root), 'utf8');
  assert.match(content, /CONFIRM_WRITE_SENTINEL_07b2/);
  const cached = JSON.parse(run(root, 'cache', 'list'));
  assert.equal(cached.count, 0, '确认直写不得产生 cache 候选');
});

/**
 * Given：预览含两条合格条目，宿主只勾选第一条
 * When：applyConfirmations 只带第一条
 * Then：第一条 written，第二条 declined 且不写入；不误报失败
 * 防回归：未选条目被写入，或被误报为失败
 */
test('partial selection writes only the confirmed item and reports others declined', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-03', query: 'CONFIRM_PARTIAL_SENTINEL' });
  const end = await session.endTask({ conclusions: [
    eligible('CONFIRM_PARTIAL_SELECTED_07c3'),
    eligible('CONFIRM_PARTIAL_SKIPPED_07c3'),
  ] });

  const applied = await session.applyConfirmations([envelopeFor(end, 'add:1')]);

  const statuses = Object.fromEntries(applied.items.map((row) => [row.key, row.status]));
  assert.equal(statuses['add:1'], 'written');
  assert.equal(statuses['add:2'], 'declined', '未选条目应如实报 declined');
  const content = fs.readFileSync(memory(root), 'utf8');
  assert.match(content, /CONFIRM_PARTIAL_SELECTED_07c3/);
  assert.doesNotMatch(content, /CONFIRM_PARTIAL_SKIPPED_07c3/, '未选条目不得写入');
  assert.equal(applied.counts.failed, 0, '未选条目不是失败');
});

/**
 * Given：预览含一条物理删除提案（requires_standalone）
 * When：宿主把它与新增一起勾选，但未给 standalone_confirmed
 * Then：删除被拒绝（refused）；新增照常写入；未产生半删状态
 * 防回归：物理删除顺带普通勾选即被执行
 */
test('physical delete requires standalone confirmation and is refused without it', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  addRecord(root, 'CONFIRM_DELETE_TARGET_07d4');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-04', query: 'CONFIRM_DELETE_SENTINEL' });
  const end = await session.endTask({ conclusions: [
    eligible('CONFIRM_DELETE_NEW_07d4'),
    { kind: 'delete', target: '0001', evidence: '用户明确要求删除该条' },
  ] });

  const applied = await session.applyConfirmations([
    envelopeFor(end, 'add:1'), envelopeFor(end, 'delete:0001'),
  ]);

  const statuses = Object.fromEntries(applied.items.map((row) => [row.key, row.status]));
  assert.equal(statuses['delete:0001'], 'refused', '未独立选择的删除必须被拒绝');
  assert.equal(statuses['add:1'], 'written', '独立项不受删除拒绝影响');
  const content = fs.readFileSync(memory(root), 'utf8');
  assert.match(content, /CONFIRM_DELETE_TARGET_07d4/, '目标记录仍保留');
  assert.match(content, /CONFIRM_DELETE_NEW_07d4/);
});

/**
 * Given：预览含一条对既有记录的修订，预览后该记录被外部并发修改
 * When：宿主勾选修订并 applyConfirmations
 * Then：该项 paused-conflict 暂停并附现状差异；同批另一新增照常写入；
 *       旧预览内容不得覆盖并发后的新正文
 * 防回归：TOCTOU 写入覆盖并发改动，或一项冲突拖垮全部确认
 */
test('concurrent change pauses the affected item while siblings continue', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  addRecord(root, 'CONFIRM_RACE_ORIGINAL_07e5');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-05', query: 'CONFIRM_RACE_SENTINEL' });
  const end = await session.endTask({ conclusions: [
    eligible('CONFIRM_RACE_NEW_07e5'),
    { kind: 'revise', target: '0001', content: 'CONFIRM_RACE_STALE_07e5', evidence: '实测新结论' },
  ] });

  // 预览之后、确认之前，外部并发改动目标记录（真实独立 CLI 写入）。
  addRecord(root, 'CONFIRM_RACE_EXTERNAL_07e5');
  const body = path.join(root, 'race.txt');
  fs.writeFileSync(body, 'CONFIRM_RACE_EXTERNAL_07e5');
  run(root, 'update', '0001', '--content-file', body);

  const applied = await session.applyConfirmations([
    envelopeFor(end, 'add:1'), envelopeFor(end, 'revise:0001'),
  ]);

  const statuses = Object.fromEntries(applied.items.map((row) => [row.key, row.status]));
  assert.equal(statuses['revise:0001'], 'paused-conflict', '并发变更的条目应暂停');
  assert.equal(statuses['add:1'], 'written', '独立新增应继续');
  const content = fs.readFileSync(memory(root), 'utf8');
  assert.match(content, /CONFIRM_RACE_EXTERNAL_07e5/, '并发后的现场正文必须保留');
  assert.doesNotMatch(content, /CONFIRM_RACE_STALE_07e5/, '旧预览不得覆盖并发后的新内容');
  assert.ok(applied.rePreview, '冲突项应附基于现状的重新预览');
});

/**
 * Given：一个新 MemorySession 实例（未经历本轮收尾）试图提交「确认信封」
 * When：applyConfirmations 在新实例上调用
 * Then：全部条目 stale-confirmation，零写入；真实 task_id 也不可伪造
 * 防回归：新实例 + 猜 task_id 重建授权
 */
test('forged confirmation from a fresh instance cannot write anything', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-06', query: 'CONFIRM_FORGE_SENTINEL' });
  const end = await session.endTask({ conclusions: [eligible('CONFIRM_FORGE_07f6')] });
  assert.equal(end.savePreview.items.length, 1);

  const forged = { ...end.savePreview.items[0] };
  const impostor = new MemorySession({ projectRoot: root, agent: null });
  await impostor.beginTask({ task_id: 'confirm-task-06', query: 'CONFIRM_FORGE_SENTINEL' });
  await impostor.endTask(); // 产生并消耗 impostor 自己的 handle（若有）
  const applied = await impostor.applyConfirmations([forged]);

  assert.equal(applied.items.every((row) => row.status === 'stale-confirmation'), true,
    `伪造确认应全部被拒：${JSON.stringify(applied.items)}`);
  const content = fs.readFileSync(memory(root), 'utf8');
  assert.doesNotMatch(content, /CONFIRM_FORGE_07f6/, '伪造确认不得写入');
  assert.equal(applied.counts.written, 0);
});

/**
 * Given：--no-save（任务级或会话级）关闭自动保存
 * When：任务收尾带合格结论
 * Then：不出预览、不出 handle、不写 memory 与 cache；save 审计为 disabled
 * 防回归：--no-save 只挡住写入但仍然弹出确认建议
 */
test('no-save suppresses the save preview entirely', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'false', auto_rate: 'false' });
  const before = fs.readFileSync(memory(root));
  const audit = auditLog();
  const session = new MemorySession({ projectRoot: root, agent: null, audit });
  await session.beginTask({ task_id: 'confirm-task-07', query: 'CONFIRM_NOSAVE_SENTINEL' });

  const end = await session.endTask({ conclusions: [eligible('CONFIRM_NOSAVE_07g7')] });

  assert.equal(end.savePreview, null, '--no-save 不得出预览');
  assert.equal(end.confirmHandle, null);
  assert.deepEqual(fs.readFileSync(memory(root)), before);
  assert.equal(fs.existsSync(cacheFile(root)), false);
  assert.ok(audit.events.some((event) => event.action === 'save' && event.outcome === 'blocked'));
});

/**
 * Given：预览后用户确认了 add 条目，写入成功
 * When：同一轮再次用同一信封调用 applyConfirmations
 * Then：第二次报 already-done（不重复写入、不报失败）；库内容不变
 * 防回归：同轮重试导致重复写入，或误报失败
 */
test('same-round retry of a written item reports already-done, not a duplicate write', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-08', query: 'CONFIRM_REPLAY_SENTINEL' });
  const end = await session.endTask({ conclusions: [eligible('CONFIRM_REPLAY_07h8')] });
  const envelope = envelopeFor(end, 'add:1');
  const first = await session.applyConfirmations([envelope]);
  assert.equal(first.items[0].status, 'written');
  const afterFirst = fs.readFileSync(memory(root));

  const second = await session.applyConfirmations([envelope]);

  assert.equal(second.items[0].status, 'already-done', '已写键重试应报 already-done');
  assert.deepEqual(fs.readFileSync(memory(root)), afterFirst, '重试不得再次写入');
  assert.equal(second.counts.failed, 0);
});

/**
 * Given：任务收尾时库损坏（配置破坏触发整库停写）
 * When：endTask 带合格结论
 * Then：不出预览、不出 handle，memory 与 cache 均不变，审计指出失败
 * 防回归：损坏库仍被生成确认预览并尝试写入
 */
test('corrupt library yields no preview and no writes', async () => {
  const root = temp();
  init(root);
  addRecord(root, 'CONFIRM_CORRUPT_BASE_07i9');
  fs.writeFileSync(config(root), 'version: 1\nauto_load: maybe\nauto_save: true\nauto_rate: false\n');
  const before = fs.readFileSync(memory(root));
  const audit = auditLog();
  const session = new MemorySession({ projectRoot: root, agent: null, audit });
  await session.beginTask({ task_id: 'confirm-task-09', query: 'CONFIRM_CORRUPT_SENTINEL' });

  const end = await session.endTask({ conclusions: [eligible('CONFIRM_CORRUPT_07i9')] });

  assert.equal(end.savePreview, null, '损坏库不得出预览');
  assert.equal(end.confirmHandle, null);
  assert.deepEqual(fs.readFileSync(memory(root)), before);
  assert.equal(fs.existsSync(cacheFile(root)), false);
  assert.ok(audit.events.some((event) => event.action === 'save' && event.outcome === 'blocked'));
});

/**
 * Given：暂停条目已按现状刷新进本轮 handle（rePreview 返回新信封）
 * When：宿主勾选 rePreview 里的刷新条目并再次 applyConfirmations
 * Then：刷新条目按新基准版本写入成功（written）；不是 stale-confirmation
 * 防回归：并发暂停后同轮无法完成重新确认，或刷新条目被误拒
 */
test('refreshed paused item can be re-confirmed and written in the same round', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  addRecord(root, 'CONFIRM_RETRY_ORIGINAL_07j');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-10', query: 'CONFIRM_RETRY_SENTINEL' });
  const end = await session.endTask({ conclusions: [
    { kind: 'revise', target: '0001', content: 'CONFIRM_RETRY_STALE_07j', evidence: '实测新结论' },
  ] });

  // 预览后外部并发改动目标记录。
  const body = path.join(root, 'race.txt');
  fs.writeFileSync(body, 'CONFIRM_RETRY_EXTERNAL_07j');
  run(root, 'update', '0001', '--content-file', body);

  const first = await session.applyConfirmations([envelopeFor(end, 'revise:0001')]);
  assert.equal(first.items[0].status, 'paused-conflict');
  assert.ok(first.rePreview && first.rePreview.items.length === 1, '暂停项应有刷新预览');

  // 重新勾选刷新后的条目（新信封，新基准版本）。
  const second = await session.applyConfirmations([first.rePreview.items[0]]);
  assert.equal(second.items[0].status, 'written', `刷新条目应可写入：${JSON.stringify(second.items)}`);
  const content = fs.readFileSync(memory(root), 'utf8');
  assert.match(content, /CONFIRM_RETRY_EXTERNAL_07j\nCONFIRM_RETRY|CONFIRM_RETRY_STALE_07j/);
});

/**
 * Given：首轮确认 add 失败（写入前注入失败），现场仍未写入
 * When：同轮用原信封重试且失败已解除
 * Then：重试先查现场（未达目标）后写入成功 written；不误报 already-done
 * 防回归：失败项同轮无法重试，或未查现场就跳过
 */
test('failed item can be retried in the same round after the failure clears', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-11', query: 'CONFIRM_FAILRETRY_SENTINEL' });
  const end = await session.endTask({ conclusions: [eligible('CONFIRM_FAILRETRY_07k')] });
  const envelope = envelopeFor(end, 'add:1');

  // 第一轮：注入 add 失败（临时 runner 包装，只失败一次）。
  const realRunCli = session.runCli;
  let addFailures = 1;
  session.runCli = (request) => {
    if (request.args[0] === 'add' && addFailures > 0) { addFailures -= 1; throw new Error('模拟写入失败'); }
    return realRunCli(request);
  };
  const first = await session.applyConfirmations([envelope]);
  assert.equal(first.items[0].status, 'failed', '首轮应报失败');
  session.runCli = realRunCli;

  const second = await session.applyConfirmations([envelope]);
  assert.equal(second.items[0].status, 'written', `失败解除后同轮重试应成功：${JSON.stringify(second.items)}`);
  assert.match(fs.readFileSync(memory(root), 'utf8'), /CONFIRM_FAILRETRY_07k/);
});

/**
 * Given：有效库且 auto_save 开启，任务收尾提交一条合格短判断候选（未显式确认）
 * When：endTask 只收到 proposal，没有任何 confirm 选择
 * Then：结果给出含差异与依据的保存预览；memory.md 与 cache.jsonl 均不变，cache 无候选
 * 防回归：收尾把内容候选自动暂存进 cache 队列（旧语义），未经确认即产生待处理队列
 */
test('endTask proposes eligible content without writing memory or cache until confirmed', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'true', auto_rate: 'false' });
  const before = fs.readFileSync(memory(root));
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'confirm-task-01', query: 'CONFIRM_PREVIEW_SENTINEL' });

  const end = await session.endTask({ conclusions: [eligible('CONFIRM_PREVIEW_SENTINEL_07a1')] });

  assert.ok(end.savePreview, 'endTask 应给出保存预览');
  assert.equal(end.savePreview.items.length, 1, '合格候选应出现在预览中');
  assert.match(JSON.stringify(end.savePreview.items[0]), /CONFIRM_PREVIEW_SENTINEL_07a1/);
  assert.ok(end.savePreview.items[0].evidence, '预览条目应带依据');
  assert.deepEqual(fs.readFileSync(memory(root)), before, '未确认不得改写 memory.md');
  assert.equal(fs.existsSync(cacheFile(root)), false, '未确认不得创建 cache.jsonl');
  const cached = JSON.parse(run(root, 'cache', 'list'));
  assert.equal(cached.count, 0, '不得产生候选队列');
});
