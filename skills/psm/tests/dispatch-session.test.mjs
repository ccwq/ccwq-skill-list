import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySession } from '../scripts/memory-session.mjs';

// 作用期与跳过语义（工单 04 验收第 4 条）：任务级开关只作用一次任务，
// 会话级开关持续至会话结束；--no-load 跳过启动时库探测、缺库提示和自动召回，
// 收尾需要库时再查。项目必读规则属于 skill 文档行为，不在本 seam 内。

// 临时项目根建在本任务登记的隔离目录下，用例自清理；不触碰系统临时目录。
const tempRootBase = path.join(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '.scratch', '04-temp',
);

const temp = () => fs.mkdtempSync(path.join(tempRootBase, 'psm-dispatch-session-'));

const statusOutput = (state) => JSON.stringify({
  state, label: state, writable: state === 'valid', failure_point: null,
  reasons: [], notice: state === 'missing' ? '未使用项目记忆' : '', next_step: '',
});

/** 构造一个假 runner：不落盘、可注入 library-status 输出，记录所有 CLI 调用。 */
function fakeRunner(initialState = 'valid') {
  const calls = [];
  const state = { library: initialState };
  const run = ({ args }) => {
    calls.push(args.join(' '));
    if (args[0] === 'library-status') return { stdout: statusOutput(state.library), stderr: '', status: 0 };
    if (args[0] === 'config') return { stdout: JSON.stringify({ config: { auto_load: true, auto_save: true, auto_rate: true } }), stderr: '', status: 0 };
    if (args[0] === 'validate' || args[0] === 'read') return { stdout: '', stderr: '', status: 0 };
    if (args[0] === 'inspect') {
      return { stdout: JSON.stringify({ records: [{ id: '0001', type: 'fact', content: '示例结论', status: 'active', score: 1 }] }), stderr: '', status: 0 };
    }
    if (args[0] === 'cache') return { stdout: JSON.stringify({ event_id: 'ev1', status: 'pending' }), stderr: '', status: 0 };
    return { stdout: '', stderr: '', status: 0 };
  };
  return { calls, state, run };
}

// 共享候选：合格提案（带依据，符合收尾确认门槛）。
const candidate = {
  type: 'fact', content: '收尾保存的结论', verified: true, isNew: true, conflictFree: true,
  evidence: { reason: '任务实测结论', observation: '收尾保存的结论' },
};

/**
 * Given：`--no-load` 的任务（任务级 auto_load=false），库有效
 * When：宿主开始任务
 * Then：启动时不做库探测、不做自动召回；payload 无库状态、记忆为空
 * 防回归：--no-load 只关掉 auto_load 但仍做启动探测和召回
 */
test('--no-load skips the startup probe and recall entirely', async () => {
  const root = temp();
  const runner = fakeRunner('valid');
  const session = new MemorySession({ projectRoot: root, runCli: runner.run });

  const payload = await session.beginTask({ task_id: 't1', query: '带 --no-load 的任务', auto_load: false });

  const invoked = runner.calls.map((c) => c.split(' ')[0]);
  assert.equal(invoked.includes('library-status'), false, '--no-load 不得做启动库探测');
  assert.equal(invoked.includes('read'), false, '--no-load 不得做自动读取');
  assert.equal(invoked.includes('inspect'), false, '--no-load 不得做结构化召回');
  assert.deepEqual(payload.memory, []);
  assert.equal(payload.library, null, '--no-load 不做库探测，payload 不带库状态');
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Given：`--no-load` 的任务，项目缺库
 * When：宿主开始任务
 * Then：不发「未使用项目记忆」缺库提示，不探测库
 * 防回归：--no-load 任务仍对缺库发提示
 */
test('--no-load skips the missing-library notice on a missing library', async () => {
  const root = temp();
  const runner = fakeRunner('missing');
  const audit = [];
  const session = new MemorySession({ projectRoot: root, runCli: runner.run, audit: { emit: (e) => audit.push(e) } });

  const payload = await session.beginTask({ task_id: 't2', query: '缺库但关闭加载', auto_load: false });

  assert.equal(audit.filter((e) => e.action === 'library').length, 0, '--no-load 不发缺库提示');
  assert.equal(runner.calls.some((c) => c.startsWith('library-status')), false);
  assert.deepEqual(payload.memory, []);
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Given：`--no-load` 任务开始时库缺失，收尾时库已就绪且有待保存结论
 * When：收尾执行 endTask
 * Then：收尾时才查库并给出保存预览（确认后直写；本用例未确认，零写入）
 * 防回归：开始时跳过探测导致收尾永久放弃保存
 */
test('--no-load rechecks the library at wrap-up when saving needs it', async () => {
  const root = temp();
  const runner = fakeRunner('missing');
  const session = new MemorySession({ projectRoot: root, runCli: runner.run });

  const payload = await session.beginTask({ task_id: 't3', query: '晚建库的 --no-load 任务', auto_load: false });
  // 任务进行中项目显式接入了库：收尾需要库时再查应能发现它。
  runner.state.library = 'valid';

  const result = await session.endTask({ candidates: [candidate] });

  assert.equal(payload.library, null);
  const probes = runner.calls.filter((c) => c.startsWith('library-status'));
  assert.equal(probes.length, 1, '库探测应恰好发生在收尾');
  assert.ok(result.savePreview, '收尾应出保存预览');
  assert.equal(result.savePreview.items.length, 1, '合格候选应进预览');
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Given：`--no-load` 任务，收尾时库仍缺失且有结论要保存
 * When：收尾执行 endTask
 * Then：收尾查库发现缺失，不出预览、不写 cache、不写记忆库
 * 防回归：收尾对缺库盲目写 cache 或误报已保存
 */
test('--no-load wrap-up on a still-missing library stages nothing', async () => {
  const root = temp();
  const runner = fakeRunner('missing');
  const session = new MemorySession({ projectRoot: root, runCli: runner.run });

  await session.beginTask({ task_id: 't4', query: '缺库 --no-load 收尾', auto_load: false });

  const result = await session.endTask({ candidates: [candidate] });

  assert.equal(runner.calls.some((c) => c.startsWith('cache')), false, '缺库时收尾不得写 cache');
  assert.equal(runner.calls.some((c) => c.startsWith('add')), false, '缺库时收尾不得写记忆库');
  assert.equal(result.savePreview, null, '缺库时收尾不得出预览');
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Given：会话级 `--no-save-session`（sessionOverrides.auto_save=false）持续生效
 * When：该会话内的任务带候选收尾
 * Then：自动保存关闭，不出预览；另一无会话覆盖的任务照常出预览
 * 防回归：会话级关闭在后续任务中失效，或任务级覆盖泄漏到其他任务
 */
test('session-level no-save persists across the task, task-level applies once', async () => {
  const root = temp();
  const inSession = fakeRunner('valid');
  const sessionTask = new MemorySession({ projectRoot: root, runCli: inSession.run, sessionOverrides: { auto_save: false } });
  await sessionTask.beginTask({ task_id: 's1', query: '会话内任务' });
  const inSessionResult = await sessionTask.endTask({ candidates: [candidate] });

  const outside = fakeRunner('valid');
  const plainTask = new MemorySession({ projectRoot: root, runCli: outside.run });
  await plainTask.beginTask({ task_id: 's2', query: '会话外任务' });
  const plainResult = await plainTask.endTask({ candidates: [candidate] });

  assert.equal(inSessionResult.savePreview, null, '会话级关闭应贯穿本任务收尾');
  assert.equal(inSessionResult.cache.total, 0, '会话级 --no-save-session 下无内容候选');
  assert.ok(plainResult.savePreview, '无会话覆盖的任务不受影响');
  fs.rmSync(root, { recursive: true, force: true });
});
