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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-runtime-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});
const memory = (root) => path.join(dataBase(root), 'memory.md');
const config = (root) => path.join(dataBase(root), 'config.yaml');

function init(root, values = {}) {
  run(root, 'init');
  const lines = fs.readFileSync(config(root), 'utf8').split(/\r?\n/);
  for (const [key, value] of Object.entries(values)) {
    const index = lines.findIndex((line) => new RegExp(`^${key}:`).test(line));
    if (index >= 0) lines[index] = `${key}: ${value}`;
    else lines.push(`${key}: ${value}`);
  }
  fs.writeFileSync(config(root), lines.join('\n'));
}

function addRecord(root, content) {
  const body = path.join(root, 'candidate.txt');
  fs.writeFileSync(body, content);
  run(root, 'add', '--type', 'fact', '--content-file', body);
}

function snapshot(root) {
  return fs.readFileSync(memory(root));
}

function fakeAgent() {
  const calls = [];
  return {
    calls,
    async run(context, tools) {
      calls.push({ context, tools });
      return { conclusion: { type: 'fact', content: 'runtime 新结论' }, evidence: [{ recordId: '0001', positive: true }] };
    },
  };
}

function auditLog() {
  const events = [];
  return { events, emit: (event) => events.push(event) };
}

function spyRunner(root, calls, { fail } = {}) {
  return ({ args, input }) => {
    calls.push({ args: [...args], input });
    if (fail?.(args)) throw new Error('模拟 CLI 失败');
    return {
      stdout: execFileSync(process.execPath, [cli, ...args, '--project-root', root], { encoding: 'utf8', input }),
      stderr: '',
      status: 0,
    };
  };
}

/**
 * Given：同一 active 记录与稳定 task_id，两个独立 MemorySession 重放同一结构化结果
 * When：分别收尾提交相同 record_version/kind/source 的自动证据，只确认第一次
 * Then：两次都给出含同一 event_id 的反馈预览；确认后账本只有一条事件，
 *       第二次确认报 already-done；memory.md 未确认前零变化
 * 防回归：宿主重启或任务重试造成使用反馈重复计分，或反馈未勾选即写账本
 */
test('structured automatic evidence is idempotent across sessions', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'CROSS_SESSION_EVIDENCE_SENTINEL_71a2');
  const evidence = {
    recordId: '0001', record_version: null, task_id: 'stable-task-71a2',
    kind: 'applied_success', source: 'automatic', host_confirmed: true,
    direct_result: { adopted: true }, event_id: 'stable-event-71a2',
  };
  let firstPreviewItems = null;
  for (let index = 0; index < 2; index += 1) {
    const session = new MemorySession({ projectRoot: root, agent: null });
    await session.beginTask({ task_id: 'stable-task-71a2', query: 'CROSS_SESSION_EVIDENCE_SENTINEL_71a2' });
    evidence.record_version = session.loadedRecords.get('0001').record_version;
    const end = await session.endTask({ evidence: [evidence] });
    assert.equal(end.ratePreview.items.length, 1, '可信宿主结果应进入反馈预览');
    assert.equal(end.ratePreview.items[0].evidence.event_id, 'stable-event-71a2', '反馈应绑定稳定 event_id');
    if (index === 0) assert.deepEqual(JSON.parse(run(root, 'evidence', 'inspect')).events, [], '未确认不得写账本');
    assert.equal(JSON.parse(run(root, 'cache', 'list')).count, 0, '反馈不得写 cache 候选');
    firstPreviewItems ??= end.ratePreview.items;
    await session.applyConfirmations([end.ratePreview.items[0]]);
  }
  const events = JSON.parse(run(root, 'evidence', 'inspect')).events;
  assert.equal(events.length, 1, '同一次结果只计一条事件');
  assert.equal(events[0].event_id, 'stable-event-71a2');
  assert.deepEqual(firstPreviewItems.length, 1);
});

/**
 * Given：MemorySession 已经绑定当前 task_id，输入 evidence 伪造另一个 task_id
 * When：提交带不匹配 task_id 的自动证据
 * Then：证据被拒绝，且不会写入 evidence ledger
 * 防回归：调用方通过任意 provenance 冒充另一任务的结果并获得评分
 */
test('evidence must use the current session task id', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'FORGED_TASK_ID_SENTINEL_9c31');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'current-task-9c31', query: 'FORGED_TASK_ID_SENTINEL_9c31' });
  const loaded = session.loadedRecords.get('0001');

  assert.equal(session.recordEvidence({
    recordId: '0001', record_version: loaded.record_version, task_id: 'forged-task-9c31',
    kind: 'applied_success', source: 'automatic', direct_result: { adopted: true },
  }), false);
  await session.endTask();
  assert.deepEqual(JSON.parse(run(root, 'evidence', 'inspect')).events, []);
});

/**
 * Given：自动 evidence 只有 applied_success/still_valid 声明，没有 host 直接结果
 * When：提交该 evidence 并结束任务
 * Then：不产生任何投票候选，账本不变且不产生 positive 派生分
 * 防回归：Agent 自述“已成功/仍有效”绕过 host-confirmed 结果门槛
 */
test('automatic positive evidence without direct host outcome cannot score', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'NO_DIRECT_RESULT_SENTINEL_4e22');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'no-direct-task-4e22', query: 'NO_DIRECT_RESULT_SENTINEL_4e22' });
  const loaded = session.loadedRecords.get('0001');
  assert.equal(session.recordEvidence({
    recordId: '0001', record_version: loaded.record_version, task_id: 'no-direct-task-4e22',
    kind: 'still_valid', source: 'automatic', host_confirmed: true,
  }), true);
  await session.endTask();
  const record = JSON.parse(run(root, 'inspect', '0001'));
  const events = JSON.parse(run(root, 'evidence', 'inspect')).events;
  const cached = JSON.parse(run(root, 'cache', 'list'));
  assert.equal(record.positive, 0);
  assert.deepEqual(events, []);
  assert.equal(cached.count, 0);
});

/**
 * Given：Agent 返回 evidence 自述 applied_success，但 host 没有显式确认结果
 * When：仅用 Agent 的 endTask 结果结束任务
 * Then：Agent 自述不会进入 cache、ledger 或增加 positive
 * 防回归：模型输出的 host_confirmed/直接结果字段被错误信任
 */
test('agent self-reported evidence cannot auto-rate', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'AGENT_SELF_REPORT_SENTINEL_5d44');
  const agent = {
    async run() {
      return { evidence: [{
        recordId: '0001', kind: 'applied_success', source: 'automatic',
        direct_result: { adopted: true },
      }] };
    },
  };
  const session = new MemorySession({ projectRoot: root, agent });
  await session.beginTask({ task_id: 'agent-self-report-5d44', query: 'AGENT_SELF_REPORT_SENTINEL_5d44' });
  await session.endTask();
  assert.deepEqual(JSON.parse(run(root, 'evidence', 'inspect')).events, []);
  assert.equal(JSON.parse(run(root, 'cache', 'list')).count, 0);
});

/**
 * Given：自动结果声明 applied_failure，但没有直接因果证明
 * When：MemorySession 记录该结构化证据
 * Then：证据没有投票方向，不产生投票候选也不自动扣分
 * 防回归：无法归因的失败被自动扣分，造成长期悲观偏差
 */
test('unattributable automatic failures produce no vote candidate', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'UNATTRIBUTED_FAILURE_SENTINEL_2d8c');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'failure-task-2d8c', query: 'UNATTRIBUTED_FAILURE_SENTINEL_2d8c' });
  const loaded = session.loadedRecords.get('0001');
  assert.equal(session.recordEvidence({ recordId: '0001', record_version: loaded.record_version,
    task_id: 'failure-task-2d8c', kind: 'applied_failure', source: 'automatic' }), true);
  await session.endTask();
  const record = JSON.parse(run(root, 'inspect', '0001'));
  const events = JSON.parse(run(root, 'evidence', 'inspect')).events;
  const cached = JSON.parse(run(root, 'cache', 'list'));
  assert.equal(record.negative, 0);
  assert.deepEqual(events, []);
  assert.equal(cached.count, 0);
});

/**
 * Given：配置包含非法 retrieval 值或 all 模式但没有 maintenance 用途
 * When：MemorySession 解析策略并开始任务
 * Then：两种情况都 fail-closed，不加载 memory
 * 防回归：新增检索配置缺失/越权时静默采用危险策略
 */
test('retrieval configuration invalidity and all-mode usage fail closed', async () => {
  for (const value of ['maybe', 'all']) {
    const root = temp();
    init(root);
    addRecord(root, `RETRIEVAL_CONFIG_SENTINEL_${value}`);
    const raw = fs.readFileSync(config(root), 'utf8').replace(/^load_mode: relevant$/m, `load_mode: ${value}`);
    fs.writeFileSync(config(root), raw);
    const session = new MemorySession({ projectRoot: root, agent: null });
    await session.beginTask(value === 'all' ? { query: 'sentinel' } : {});
    assert.equal(session.policy.failClosed, true, value);
  }
  const root = temp(); init(root); addRecord(root, 'MAINTENANCE_ALL_SENTINEL_92fe');
  fs.writeFileSync(config(root), fs.readFileSync(config(root), 'utf8').replace(/^load_mode: relevant$/m, 'load_mode: all'));
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ maintenance: true, query: 'MAINTENANCE_ALL_SENTINEL' });
  assert.equal(session.policy.failClosed, false);
  assert.equal(session.policy.retrieval.load_mode, 'all');
});

/**
 * Given：真实临时 memory 库含有只应被禁用策略隔离的唯一 sentinel
 * When：以 auto_load=false 启动 MemorySession，并让 fake Agent 捕获 host payload
 * Then：context 不含 sentinel，且没有读取动作与持久化变化
 * 防回归：false 只作为提示词而未真正阻断 memory 文本进入 Agent 上下文
 */
test('auto_load=false is fail-closed and keeps sentinel out of context', async () => {
  const root = temp();
  init(root, { auto_load: 'false', auto_save: 'false', auto_rate: 'false' });
  addRecord(root, 'DISABLED_LOAD_SENTINEL_9f2a');
  const before = snapshot(root);
  const agent = fakeAgent();
  const audit = auditLog();
  const cliCalls = [];
  const session = new MemorySession({ projectRoot: root, agent, audit, runCli: spyRunner(root, cliCalls) });

  await session.beginTask();
  await session.endTask();

  assert.equal(agent.calls.length, 1);
  assert.deepEqual(agent.calls[0].context.memory, []);
  assert.doesNotMatch(JSON.stringify(agent.calls[0].context), /DISABLED_LOAD_SENTINEL_9f2a/);
  assert.deepEqual(snapshot(root), before);
  assert.equal(cliCalls.some(({ args }) => args[0] === 'read'), false);
  assert.ok(audit.events.some((event) => event.action === 'load' && event.outcome === 'blocked'));
  assert.ok(audit.events.some((event) => event.action === 'save' && event.outcome === 'blocked'));
  assert.ok(audit.events.some((event) => event.action === 'rate' && event.outcome === 'blocked'));
  assert.doesNotMatch(JSON.stringify(audit.events), /DISABLED_LOAD_SENTINEL_9f2a/);
});

/**
 * Given：auto_load/save/rate 全部开启，且 active 库含有唯一 sentinel
 * When：完成一次合格结论并重复提交同一可信宿主使用结果
 * Then：新结论只出现在保存预览（未确认零写入）；可信结果只产生一条反馈条目
 *       （同批去重），未确认时账本零事件；审计不含 confirm_token
 * 防回归：重复 endTask 或重复证据导致分数膨胀，或未确认即直写
 */
test('enabled lifecycle loads, proposes once, and deduplicates positive rating', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'true', auto_rate: 'true' });
  addRecord(root, 'ENABLED_LOAD_SENTINEL_7b31');
  const before = snapshot(root).toString();
  const agent = fakeAgent();
  const audit = auditLog();
  const session = new MemorySession({ projectRoot: root, agent, audit });

  await session.beginTask();
  const loaded = session.loadedRecords.get('0001');
  const trustedEvidence = { recordId: '0001', record_version: loaded.record_version,
    kind: 'applied_success', source: 'automatic', host_confirmed: true,
    direct_result: { adopted: true }, event_id: 'enabled-event-7b31' };
  const end = await session.endTask({
    conclusions: [{ type: 'fact', content: 'runtime 新结论', verified: true, isNew: true, conflictFree: true, evidence: '宿主实测' }],
    evidence: [trustedEvidence, { ...trustedEvidence }],
  });
  const after = snapshot(root).toString();
  const cached = JSON.parse(run(root, 'cache', 'list'));

  assert.equal(end.savePreview.items.length, 1, '新结论应出现在保存预览');
  // confirmHandle 描述符只含计数与 next_action，不含 confirm_token；
  // token 只随预览条目走（宿主勾选凭据），audit 不得承载授权凭证。
  assert.deepEqual(end.confirmHandle, { item_count: 2, next_action: 'applyConfirmations' });
  assert.doesNotMatch(JSON.stringify(end.audit), /confirm_token/);
  assert.equal(end.ratePreview.items.length, 1, '同一结果在本轮重复提交只出一条反馈条目');
  assert.equal(end.ratePreview.skipped.some((s) => s.reason === 'duplicate'), true, '重复提交应列入 skipped');
  assert.equal(after, before, '未确认不得改写记忆库');
  assert.deepEqual(JSON.parse(run(root, 'evidence', 'inspect')).events, [], '未确认零账本事件');
  assert.equal(cached.count, 0, '反馈不得写 cache 候选');
  assert.equal(audit.events.filter((event) => event.action === 'rate' && event.outcome === 'blocked').length, 0);
  assert.equal(audit.events.filter((event) => event.action === 'rate' && event.outcome === 'allowed').length, 1,
    'rate 钩子推进到待确认即 allowed');
});

/**
 * Given：同一 task_id 的反馈事件已在账本（前一轮已确认落账）
 * When：新会话同 task_id 重放同一 event_id 并确认
 * Then：确认报 already-done（no-op 语义），账本仍只有一条该 id 事件
 * 防回归：重复确认被错误报告为新增成功或重复计分
 */
test('confirmed feedback distinguishes applied duplicates from pending candidates', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'DUPLICATE_FEEDBACK_SENTINEL');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'duplicate-feedback-task' });
  const loaded = session.loadedRecords.get('0001');
  const evidence = {
    recordId: '0001', record_version: loaded.record_version, task_id: 'duplicate-feedback-task',
    kind: 'applied_success', source: 'automatic', host_confirmed: true,
    direct_result: { adopted: true }, event_id: 'stable-event-dup',
  };
  const first = await session.endTask({ evidence: [evidence] });
  const firstApplied = await session.applyConfirmations([first.ratePreview.items[0]]);
  assert.equal(firstApplied.items[0].status, 'written');
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 1);

  const retry = new MemorySession({ projectRoot: root, agent: null });
  await retry.beginTask({ task_id: 'duplicate-feedback-task' });
  const loaded2 = retry.loadedRecords.get('0001');
  const end = await retry.endTask({ evidence: [{ ...evidence, record_version: loaded2.record_version }] });

  assert.equal(end.ratePreview.items.length, 1, '重放仍给出反馈条目（幂等写入兜底）');
  const applied = await retry.applyConfirmations([end.ratePreview.items[0]]);
  assert.equal(applied.items[0].status, 'already-done', `重复事件应报 already-done：${JSON.stringify(applied.items)}`);
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 1, '账本不重复计分');
  assert.equal(applied.counts.failed, 0);
});
/**
 * Given：配置开启，但 session 与 task override 依次关闭不同能力
 * Then：task 优先于 session，session 优先于 config，且最终策略可审计
 * 防回归：覆盖层级反转导致禁用策略被配置值重新开启
 */
test('policy precedence is task, then session, then config', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'true', auto_rate: 'true' });
  const audit = auditLog();
  const agent = fakeAgent();
  const session = new MemorySession({
    projectRoot: root,
    agent,
    audit,
    policy: { auto_load: false, auto_save: true, auto_rate: true },
  });
  await session.beginTask({ policy: { auto_load: true, auto_save: false } });
  await session.endTask({ conclusions: [{ type: 'fact', content: '不应自动保存' }] });

  assert.equal(session.policy.auto_load, true);
  assert.equal(session.policy.auto_save, false);
  assert.equal(session.policy.auto_rate, true);
  assert.ok(audit.events.some((event) => event.action === 'save' && event.outcome === 'blocked'));
});

/**
 * Given：memory 自动能力已启用，但 Agent 尝试直接访问文件系统和 memory CLI
 * When：通过 host 提供的 task capability layer 发起 bypass 请求
 * Then：两种请求均被拒绝，且拒绝事件不暴露 memory body
 * 防回归：Agent 绕过 MemorySession 直接读写或评分
 */
test('task capabilities reject direct store and memory CLI access', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'true', auto_rate: 'true' });
  addRecord(root, 'CAPABILITY_SENTINEL_3e44');
  const audit = auditLog();
  const agent = fakeAgent();
  const session = new MemorySession({ projectRoot: root, agent, audit });
  await session.beginTask();

  assert.equal(typeof agent.calls[0].tools.readMemory, 'undefined');
  assert.equal(typeof agent.calls[0].tools.writeMemory, 'undefined');
  assert.equal(typeof agent.calls[0].tools.scoreMemory, 'undefined');
  await assert.rejects(() => session.invokeTool('readMemory'), /拒绝|禁止|unavailable/i);
  await assert.rejects(() => session.invokeTool('writeMemory'), /拒绝|禁止|unavailable/i);
  assert.doesNotMatch(JSON.stringify(audit.events), /CAPABILITY_SENTINEL_3e44/);
});

/**
 * Given：配置或 active store 不安全
 * When：启动 MemorySession
 * Then：解析失败进入 fail-closed，context 为空且不发生 durable mutation
 * 防回归：损坏配置/存储被当成开启状态继续读写或评分
 */
test('invalid configuration or unsafe store resolves all automation disabled', async () => {
  const root = temp();
  // 先在库还健康时写入 sentinel 记录，再破坏配置：配置损坏后整库停读停写，
  // 因此不能在配置已损坏的状态下准备夹具。测试意图（配置无效 → fail-closed）
  // 不变，只是夹具顺序与「配置损坏即停写」的新契约对齐。
  init(root);
  addRecord(root, 'FAIL_CLOSED_SENTINEL_a812');
  fs.writeFileSync(config(root), 'version: 1\nauto_load: maybe\nauto_save: true\nauto_rate: true\n');
  const before = snapshot(root);
  const agent = fakeAgent();
  const audit = auditLog();
  const session = new MemorySession({ projectRoot: root, agent, audit });

  await session.beginTask();
  await session.endTask({ conclusions: [{ type: 'fact', content: '不应写入' }] });

  assert.deepEqual(agent.calls[0].context.memory, []);
  assert.deepEqual(snapshot(root), before);
  assert.ok(audit.events.some((event) => event.action === 'policy-resolution-failure' && event.outcome === 'failed'));
  assert.doesNotMatch(JSON.stringify(audit.events), /FAIL_CLOSED_SENTINEL_a812/);
});

/**
 * Given：配置文件分别缺失、含非法值、重复键或错误版本，且 auto_load 可能写成 false
 * When：MemorySession 解析策略并尝试开始任务
 * Then：所有情形均 fail-closed，不读取 sentinel、不保存、不评分
 * 防回归：某一个配置错误被宽松解析后重新开启自动能力
 */
test('missing, invalid, duplicate, and unsupported config fail closed', async () => {
  const cases = [
    ['missing', undefined],
    ['invalid-value', 'version: 1\nauto_load: maybe\nauto_save: true\nauto_rate: true\n'],
    ['duplicate-key', 'version: 1\nauto_load: false\nauto_load: true\nauto_save: true\nauto_rate: true\n'],
    ['unsupported-version', 'version: 99\nauto_load: false\nauto_save: true\nauto_rate: true\n'],
  ];
  for (const [name, raw] of cases) {
    const root = temp();
    init(root);
    addRecord(root, `CONFIG_FAIL_CLOSED_${name}_d31e`);
    if (raw === undefined) fs.rmSync(config(root));
    else fs.writeFileSync(config(root), raw);
    const before = snapshot(root);
    const agent = fakeAgent();
    const audit = auditLog();
    const calls = [];
    const session = new MemorySession({ projectRoot: root, agent, audit, runCli: spyRunner(root, calls) });

    await session.beginTask();
    await session.endTask({ conclusions: [{ type: 'fact', content: `不应写入-${name}`, verified: true, isNew: true, conflictFree: true }] });

    assert.equal(session.policy.failClosed, true, name);
    assert.deepEqual(agent.calls[0].context.memory, [], name);
    assert.equal(calls.some(({ args }) => args[0] === 'read'), false, name);
    assert.deepEqual(snapshot(root), before, name);
    assert.ok(audit.events.some((event) => event.action === 'policy-resolution-failure' && event.outcome === 'failed'), name);
  }
});

/**
 * Given：配置有效且允许 load，但 active memory 的 read CLI 发生错误
 * When：开始 MemorySession
 * Then：上下文为空、memoryContext 能力为 false，且 load 审计为 blocked
 * 防回归：读取异常后仍把 memoryContext=true 暴露给 Agent，形成不可用能力假象
 */
test('read failure removes memoryContext capability and fails closed', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'true', auto_rate: 'true' });
  const agent = fakeAgent();
  const audit = auditLog();
  const calls = [];
  const session = new MemorySession({
    projectRoot: root,
    agent,
    audit,
    runCli: spyRunner(root, calls, { fail: (args) => args[0] === 'read' }),
  });

  const payload = await session.beginTask();

  assert.deepEqual(payload.memory, []);
  assert.equal(payload.capabilities.memoryContext, false);
  assert.equal(agent.calls[0].tools.capabilities.memoryContext, false);
  assert.ok(audit.events.some((event) => event.action === 'load' && event.outcome === 'blocked'));
});

/**
 * Given：四个候选结论分别缺少 verified/isNew/conflictFree 或显式为 false
 * When：auto_save=true 结束任务
 * Then：没有任何候选被提交给 add CLI，memory 内容保持不变
 * 防回归：缺少安全证明字段被错误当成 true，导致自动写入未经验证结论
 */
test('automatic save requires verified, isNew, and conflictFree to be true', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'true', auto_rate: 'false' });
  const before = snapshot(root);
  const calls = [];
  const session = new MemorySession({ projectRoot: root, agent: fakeAgent(), runCli: spyRunner(root, calls) });
  await session.beginTask();
  await session.endTask({ candidates: [
    { type: 'fact', content: '缺 verified', isNew: true, conflictFree: true },
    { type: 'fact', content: '缺 isNew', verified: true, conflictFree: true },
    { type: 'fact', content: '缺 conflictFree', verified: true, isNew: true },
    { type: 'fact', content: '显式 false', verified: false, isNew: false, conflictFree: false },
  ] });

  assert.equal(calls.filter(({ args }) => args[0] === 'add').length, 0);
  assert.deepEqual(snapshot(root), before);
});

/**
 * Given：Agent 自行返回具备 verified/isNew/conflictFree 的 conclusion
 * When：host 未在 endTask 中显式传入候选结论
 * Then：不会调用 add，memory 内容保持不变
 * 防回归：Agent 自报“已验证的新结论”被错误提升为 host-confirmed 自动保存
 */
test('agent self-supplied conclusion cannot trigger automatic save', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'true', auto_rate: 'false' });
  const before = snapshot(root);
  const calls = [];
  const agent = {
    async run() {
      return { conclusion: {
        type: 'fact', content: 'Agent 自报结论', verified: true, isNew: true, conflictFree: true,
      } };
    },
  };
  const session = new MemorySession({ projectRoot: root, agent, runCli: spyRunner(root, calls) });

  await session.beginTask();
  await session.endTask();

  assert.equal(calls.filter(({ args }) => args[0] === 'add').length, 0);
  assert.deepEqual(snapshot(root), before);
});

/**
 * Given：内容候选合格、可信宿主结果也在场，且账本已有同 event_id 但内容不同的事件
 *        （公共 CLI 写入，构成确认通道的真实失败源）
 * When：宿主同时勾选保存条目与反馈条目并应用
 * Then：save 条目 written；rate 条目 failed（event_id 冲突，账本不新增自动事件）
 * 防回归：反馈写入失败被吞掉或误报为已完成
 */
test('rate write failures are reported, save confirmation unaffected', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'true', auto_rate: 'true' });
  addRecord(root, 'PARTIAL_FAILURE_SENTINEL_c904');
  const audit = auditLog();
  const session = new MemorySession({ projectRoot: root, agent: fakeAgent(), audit });
  await session.beginTask();
  const loaded = session.loadedRecords.get('0001');
  const end = await session.endTask({
    conclusions: [{ type: 'fact', content: '会成功', verified: true, isNew: true, conflictFree: true, evidence: '宿主实测' }],
    evidence: [{ recordId: '0001', record_version: loaded.record_version,
      kind: 'applied_success', source: 'automatic', host_confirmed: true,
      direct_result: { adopted: true }, event_id: 'partial-event-c904' }],
  });
  assert.ok(end.savePreview.items.length === 1 && end.ratePreview.items.length === 1,
    '夹具应同时产生两类待确认条目');

  // 注入：公共 CLI 预写同 event_id、不同内容的事件（manual human_positive），
  // 确认通道的锁内落账将撞上 event_id 冲突而失败。
  run(root, 'evidence', 'append', '--event-json', JSON.stringify({
    schema_version: 1, event_id: 'partial-event-c904', record_id: '0001',
    record_version: loaded.record_version, task_id: 'manual-inject-c904',
    kind: 'human_positive', source: 'manual',
  }));
  const before = JSON.parse(run(root, 'evidence', 'inspect')).events.length;

  const applied = await session.applyConfirmations([
    end.savePreview.items[0], end.ratePreview.items[0],
  ]);

  const statuses = Object.fromEntries(applied.items.map((row) => [row.key, row.status]));
  assert.equal(statuses['add:1'], 'written', '内容确认不受反馈失败影响');
  const rateRowPartial = applied.items.find((row) => row.kind === 'rate' && row.key.startsWith('rate:0001:'));
  assert.equal(rateRowPartial.status, 'failed', `反馈写入失败应如实上报：${JSON.stringify(applied.items)}`);
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, before,
    '冲突的反馈不得追加自动事件（不重复计分）');
  assert.match(fs.readFileSync(memory(root), 'utf8'), /会成功/, '内容确认照常写入');
});
