import test from 'node:test';
import assert from 'node:assert/strict';
import { runInvocation, createSessionState } from '../scripts/psm-entry.mjs';
import { MemorySession } from '../scripts/memory-session.mjs';

/**
 * Given：宿主收到 `/psm`（无参数）
 * When：经入口 seam 运行这次调用
 * Then：分流为 help，不创建会话、不触发任何 CLI 调用
 * 防回归：前缀解析只被单元测试而从未接入宿主工作流（生产路径无实际调用）
 */
test('the entry seam routes a blank invocation to help without any CLI call', async () => {
  const calls = [];
  const result = await runInvocation('', {
    projectRoot: 'X:/unused',
    runCli: ({ args }) => { calls.push(args.join(' ')); return { stdout: '', stderr: '', status: 0 }; },
  });

  assert.equal(result.route, 'help');
  assert.deepEqual(calls, [], '帮助路由不得触发任何 CLI 调用');
});

// ---- 行为驱动集成：调度先于动作、会话状态跨任务、安全传参 ----

const validStatus = JSON.stringify({
  state: 'valid', label: '有效库', writable: true, failure_point: null,
  reasons: [], notice: '', next_step: '',
});

/** 假 runner：记录调用、库按脚本状态应答，不落盘。 */
function fakeRunner(initialLibrary = 'valid') {
  const calls = [];
  const state = { library: initialLibrary };
  const run = ({ args }) => {
    calls.push(args.join(' '));
    if (args[0] === 'library-status') return { stdout: JSON.stringify({ state: state.library, label: state.library, writable: state.library === 'valid', failure_point: null, reasons: [], notice: '', next_step: '' }), stderr: '', status: 0 };
    if (args[0] === 'config') return { stdout: JSON.stringify({ config: { auto_load: true, auto_save: true, auto_rate: true } }), stderr: '', status: 0 };
    if (args[0] === 'validate' || args[0] === 'read') return { stdout: '', stderr: '', status: 0 };
    if (args[0] === 'inspect') return { stdout: JSON.stringify({ records: [] }), stderr: '', status: 0 };
    if (args[0] === 'cache') return { stdout: JSON.stringify({ event_id: 'ev1', status: 'pending' }), stderr: '', status: 0 };
    return { stdout: '', stderr: '', status: 0 };
  };
  return { calls, state, run };
}

/**
 * Given：宿主收到带旧开关 `-a` 的调用
 * When：经入口 seam 运行
 * Then：整次拒绝且零 CLI 调用——调度先于动作，拒绝路径不探库不建会话
 * 防回归：解析器拒了但宿主仍照旧探库/暂存
 */
test('a refused invocation performs no CLI action at all', async () => {
  const runner = fakeRunner('valid');
  const result = await runInvocation('-a 记录结论', { projectRoot: 'X:/unused', runCli: runner.run });

  assert.equal(result.route, 'refuse');
  assert.deepEqual(runner.calls, [], '拒绝路由不得有任何 CLI 调用');
});

/**
 * Given：宿主收到主题整理调用（`-c`，带自由文本主题）
 * When：经入口 seam 运行
 * Then：分流为 compile 路由并带回主题范围，不建会话、不触发任何 CLI 调用
 * 防回归：合法的主题整理被当成拒绝或被当成普通任务执行
 */
test('a compile invocation routes to the compile scope without CLI calls', async () => {
  const runner = fakeRunner('valid');
  const result = await runInvocation('-c 证书轮换', { projectRoot: 'X:/unused', runCli: runner.run });

  assert.equal(result.route, 'compile');
  assert.equal(result.topic, '证书轮换');
  assert.deepEqual(runner.calls, [], 'compile 路由本身不做任何 CLI 调用');
});

/**
 * Given：宿主收到任务调用（带正文）
 * When：经入口 seam 运行
 * Then：创建会话并走库探测与召回生命周期；payload 来自同一 seam
 * 防回归：任务调用绕过解析或绕过 MemorySession 生命周期
 */
test('a task invocation enters the real session lifecycle', async () => {
  const runner = fakeRunner('valid');
  const result = await runInvocation('排查这个报错', { projectRoot: 'X:/unused', runCli: runner.run });

  assert.equal(result.route, 'task');
  assert.ok(result.session instanceof MemorySession, '任务路由应创建真实 MemorySession');
  assert.ok(runner.calls.some((c) => c.startsWith('library-status')), '任务路径应做启动库探测');
  assert.ok(result.payload, '任务路由应交付宿主 payload');
});

/**
 * Given：项目规则触发的隐式任务（无斜杠参数）
 * When：宿主以 implicit 模式经同一 seam 运行
 * Then：走同一任务路径，做启动探测与召回
 * 防回归：隐式任务因没有斜杠参数而进入帮助或被跳过
 */
test('an implicit task follows the same task path as slash invocations', async () => {
  const runner = fakeRunner('valid');
  const result = await runInvocation('按项目规则排查这个报错', { projectRoot: 'X:/unused', runCli: runner.run, implicit: true });

  assert.equal(result.route, 'task');
  assert.ok(runner.calls.some((c) => c.startsWith('library-status')), '隐式任务同样走任务生命周期');
});

/**
 * Given：宿主在同一会话先发 `--no-save-session`，再发普通任务
 * When：两次调用共享同一 sessionState
 * Then：第一个任务收尾不出预览；第二个任务（跨任务）仍不出预览；
 *       换新 sessionState 后照常出预览
 * 防回归：会话级开关只作用一次任务，或泄漏到新会话
 */
test('session-level flags persist across tasks until a new session state', async () => {
  const state = createSessionState();
  const candidate = {
    type: 'fact', content: '收尾结论', verified: true, isNew: true, conflictFree: true,
    evidence: '任务实测',
  };

  const first = fakeRunner('valid');
  const firstResult = await runInvocation('--no-save-session', { projectRoot: 'X:/unused', runCli: first.run, sessionState: state });
  assert.equal(firstResult.route, 'session', '会话级开关单独设置即返回 session 路由');

  const second = fakeRunner('valid');
  const secondSession = await runInvocation('正常任务', { projectRoot: 'X:/unused', runCli: second.run, sessionState: state });
  const secondEnd = await secondSession.session.endTask({ candidates: [candidate] });
  assert.equal(secondEnd.savePreview, null, '同一会话内的后续任务仍受会话级关闭约束');

  const third = fakeRunner('valid');
  const thirdSession = await runInvocation('新会话任务', { projectRoot: 'X:/unused', runCli: third.run, sessionState: createSessionState() });
  const thirdEnd = await thirdSession.session.endTask({ candidates: [candidate] });
  assert.ok(thirdEnd.savePreview, '新会话不再携带旧会话级开关');
});

/**
 * Given：`--no-load` 的任务调用
 * When：经入口 seam 运行
 * Then：启动时零库探测、零召回调用
 * 防回归：入口层把 --no-load 任务照常送进探测
 */
test('a --no-load task invocation skips the startup probe at the entry layer', async () => {
  const runner = fakeRunner('valid');
  const result = await runInvocation('--no-load 查一下但别读记忆', { projectRoot: 'X:/unused', runCli: runner.run });

  assert.equal(result.route, 'task');
  assert.equal(runner.calls.some((c) => c.startsWith('library-status')), false, '--no-load 任务不得做启动库探测');
  assert.equal(runner.calls.some((c) => c.startsWith('read')), false);
  assert.equal(runner.calls.some((c) => c.startsWith('inspect')), false);
});

/**
 * Given：原始参数含 shell 特殊字符（引号、分号、重定向）
 * When：经入口 seam 运行任务
 * Then：整串作为正文参与解析与上下文，不出现命令替换或重定向执行
 * 防回归：原始参数被拼进 shell 代码
 */
test('raw slash arguments never enter a shell', async () => {
  const runner = fakeRunner('valid');
  const raw = '写引号 " && rm -rf /tmp/x; echo done';
  const result = await runInvocation(raw, { projectRoot: 'X:/unused', runCli: runner.run });

  assert.equal(result.route, 'task');
  assert.equal(result.payload && typeof result.payload, 'object');
  assert.ok(runner.calls.every((c) => !c.includes('rm -rf')), 'CLI 参数数组里不得出现注入片段');
  // 记录内容只能作为记忆正文经 stdin/参数数组传递，绝不能成为命令的一部分。
  assert.equal(runner.calls.some((c) => c.includes('echo done')), false);
});

/**
 * Given：`/psm --setup` 的接入调用，runSetup 依赖尚未注入
 * When：经入口 seam 运行
 * Then：仍返回 setup 路由与「未注入」提示，不做任何安装/建库/写规则
 * 防回归：宿主未注入 setup 依赖时静默走默认写入路径
 */
test('setup route without injected dependency reports not-wired and writes nothing', async () => {
  const calls = [];
  const result = await runInvocation('--setup', {
    projectRoot: 'X:/unused',
    runCli: ({ args }) => { calls.push(args.join(' ')); return { stdout: '', stderr: '', status: 0 }; },
  });

  assert.equal(result.route, 'setup');
  assert.ok(/未注入/.test(result.notice), `应提示未注入：${result.notice}`);
  assert.deepEqual(calls, [], '未注入依赖时零 CLI 调用');
});

/**
 * Given：宿主注入 runSetup（可注入依赖，工单 05 接线）
 * When：`/psm --setup` 经入口 seam 运行
 * Then：setup 路由调用注入的 runSetup（携带 projectRoot 与 confirmed:false 预检语义），
 *       返回其结果；未确认（confirmed 缺省）时零写入
 * 防回归：入口 setup 分支绕过注入点直连执行器，宿主无法控制写入授权
 */
test('setup route delegates to the injected runSetup dependency', async () => {
  const calls = [];
  const result = await runInvocation('--setup', {
    projectRoot: 'X:/unused',
    runSetupDeps: {
      runSetup: (options) => { calls.push(options); return { ok: false, applied: [], pending: [], errors: ['未确认接入：本次零写入，预检差异请通过 planSetup 查看'], stages: {} }; },
    },
  });

  assert.equal(result.route, 'setup');
  assert.equal(result.setup.ok, false, '未确认时执行器返回未写入');
  assert.equal(calls.length, 1, '注入的 runSetup 恰好被调用一次');
  assert.equal(calls[0].projectRoot, 'X:/unused');
  assert.equal(calls[0].confirmed, false, '入口层不带确认语义，确认由宿主交互层决定');
  assert.ok(/预检/.test(result.notice), 'notice 应指向预检差异');
});
