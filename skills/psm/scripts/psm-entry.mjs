// /psm 入口 seam：把 parseInvocation 的分流决策接到真实动作上。
// 调度先于动作：refuse / help / setup 路由不做任何 CLI 调用、不建会话；
// task 路由创建 MemorySession 进入宿主生命周期；session 路由只更新会话状态；
// maintenance 只报告路由结果（动作由对应流程承接，本 seam 未接入）。
//
// 会话状态（session-level 开关）由宿主持有并跨任务传递：
//   const state = createSessionState();        // 宿主每会话一次
//   await runInvocation(raw, { sessionState: state, ... });   // 每次调用
// 新建 state 即新会话；明确恢复 = 从 state 删除对应键。
//
// 安全边界：原始参数永远作为字符串值参与解析，不拼进 shell 命令；
// CLI 调用一律经 MemorySession 的 runner（execFile 参数数组，无 shell）。
import { MemorySession } from './memory-session.mjs';
import { parseInvocation } from './dispatch.mjs';

/** 宿主每会话持有一个对象；会话级开关写入此处，跨任务保留。 */
export function createSessionState() {
  return {
    // 'no-save' | 'no-rate' | 'no-load' …；空集合 = 无会话级覆盖
    flags: new Set(),
  };
}

const SESSION_FLAG_TO_POLICY = {
  'no-load-session': 'auto_load',
  'no-save-session': 'auto_save',
  'no-rate-session': 'auto_rate',
};

/** 从宿主会话状态计算会话级策略覆盖。 */
function sessionPolicyFrom(state) {
  const policy = {};
  for (const flag of state.flags) {
    const key = SESSION_FLAG_TO_POLICY[flag];
    if (key) policy[key] = false;
  }
  return policy;
}

/** 判别调用是否为隐式任务（无斜杠参数的项目规则触发）。 */
export function isImplicitTask(raw) {
  // 隐式任务没有 /psm 前缀：宿主直接把它当任务正文走任务路径。
  return String(raw ?? '').trim() !== '';
}

/**
 * 运行一次 /psm 调用：先分流，后动作。
 * options: { projectRoot, sessionState?, runCli?, agent?, retrieval? }
 * 返回 { route, kind, result, session? }：
 *   - help / refuse：不建会话、零 CLI 调用；
 *   - task：新建 MemorySession 并 beginTask，body 作为任务上下文；
 *   - session：把会话级开关写入宿主持有状态并返回当前策略；后续任务自然生效；
 *   - maintenance / setup：本次只报告路由结果，动作由对应流程承接（工单 04 不实现接入写入）。
 *   - compile：主题整理（-c）只报告路由与主题范围，盘点与写入由主题整理流程承接。
 */
export async function runInvocation(raw, options = {}) {
  const state = options.sessionState ?? createSessionState();
  const base = {
    projectRoot: options.projectRoot,
    runCli: options.runCli,
    agent: options.agent,
    retrieval: options.retrieval,
    recallState: options.recallState,
    wikiNeed: options.wikiNeed,
  };
  // 隐式任务（宿主项目规则触发，无斜杠参数）直接走任务路径，不进帮助。
  if (isImplicitTask(raw) && options.implicit === true) {
    return runTask(raw, base, {}, state);
  }
  const result = parseInvocation(raw);
  switch (result.kind) {
    case 'help':
      return { route: 'help', kind: 'help', result };
    case 'refuse':
      // 整次拒绝：不执行附带任务、不写入、不建会话。
      return { route: 'refuse', kind: 'refuse', result };
    case 'setup':
      // 接入分流；写入授权（confirmed）由宿主交互层决定，入口层永远以
      // confirmed:false 调用执行器——只产出预检差异，不做任何写入。
      // 未注入 runSetupDeps 时保持「未实装」提示，零 CLI 调用。
      if (typeof options.runSetupDeps?.runSetup !== 'function') {
        return { route: 'setup', kind: 'setup', result,
          notice: '接入执行器未注入：本调用只完成分流确认，未做任何写入。' };
      }
      return { route: 'setup', kind: 'setup', result,
        setup: options.runSetupDeps.runSetup({
          projectRoot: options.projectRoot,
          confirmed: false,
        }),
        notice: '接入预检完成（未确认，零写入）；差异与冲突见 setup 结果，确认后由宿主再调用执行器。' };
    case 'maintenance':
      return { route: 'maintenance', kind: 'maintenance', result };
    case 'compile':
      // 主题整理是独立维护模式：本 seam 只报告路由结果与主题范围，
      // 盘点、提问、受控写入与召回复测由对应流程承接。
      return { route: 'compile', kind: 'compile', result, topic: result.topic ?? null };
    case 'task':
      return runTask(result.body, base, result, state);
    case 'session':
      for (const flag of result.flags) state.flags.add(flag);
      return { route: 'session', kind: 'session', result,
        sessionPolicy: sessionPolicyFrom(state) };
    default:
      return { route: 'refuse', kind: 'refuse', result };
  }
}

/** 任务路径：把解析出的正文与任务级开关交给 MemorySession 生命周期。 */
async function runTask(body, base, result, state) {
  const taskOverrides = {};
  if (result.noLoad) taskOverrides.auto_load = false;
  if (result.noSave) taskOverrides.auto_save = false;
  if (result.noRate) taskOverrides.auto_rate = false;
  const { wikiNeed, ...sessionOptions } = base;
  const session = new MemorySession({
    ...sessionOptions,
    sessionOverrides: sessionPolicyFrom(state),
  });
  const payload = await session.beginTask({
    task_id: result.task_id ?? `slash-${Date.now()}`,
    query: body,
    wikiNeed,
    ...taskOverrides,
  });
  return { route: 'task', kind: 'task', result, session, payload, query: body };
}
