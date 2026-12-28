// /psm 参数前缀解析（spec §1）。
// 只解析首个普通词之前的开关；首个普通词起均为任务正文，正文原样保留、不二次扫描。
// 独立 `--` 终止前缀解析，其后必须有非空正文。
// 返回判别结果；refuse.code 供文档层映射为用法提示。

const SHORT_TO_LONG = {
  '-g': '--grilling',
  '-r': '--rate',
  '-t': '--trim',
  '-l': '--load',
  '-a': '--stage-candidate',
  '-c': '--compile',
};

// 已停用的旧暂存入口（含长写法）：在选项位置出现即整次报停。
// --cache-write 仍拒绝；短名 -c 已复用为主题盘点（--compile），不再指向暂存。
const REMOVED = new Set(['--stage-candidate', '--cache-write']);
const MAINTENANCE = new Set(['--grilling', '--rate', '--trim', '--load']);
// 主题盘点：独立维护模式，可带可选自由文本主题，不与其它开关混用。
const COMPILE = '--compile';
const TASK_FLAGS = new Set(['--no-load', '--no-save', '--no-rate']);
const SESSION_FLAGS = new Set(['--no-load-session', '--no-save-session', '--no-rate-session']);
const KNOWN = new Set(['--setup', ...MAINTENANCE, ...TASK_FLAGS, ...SESSION_FLAGS, COMPILE]);

const REFUSE_MESSAGES = {
  'unknown-switch': (name) => `未知开关 ${name}；连字符开头的正文请用 -- 传入`,
  'removed-switch': (name) => `暂存开关已停用（${name}）；不再暂存或批量落库，请使用新版收尾逐项确认`,
  'missing-body': () => '独立 -- 之后必须有非空正文',
  'setup-with-extra': () => '--setup 必须单用，不带正文和其他开关；接入与任务请分开调用',
  'maintenance-with-body': () => '维护开关不带正文；请把正文作为独立任务另行调用',
  'task-needs-body': () => '任务级关闭开关必须接任务正文',
  'session-with-body': () => '会话级开关不带正文，持续至会话结束',
  'mixed-scope': () => '任务级与会话级作用期不混用，请分开调用',
  'bad-combination': () => '非法开关组合；只有盘点（-g）与评分（-r）可以组合，主题盘点（-c）须单用',
  'compile-with-extra': () => '主题盘点（-c）是独立维护模式，须单用；主题用自由文本跟在开关后或用 -- 传入',
};

const refuse = (code, name) => {
  const format = REFUSE_MESSAGES[code] ?? (() => '用法错误');
  return { kind: 'refuse', code, message: format(name) };
};

/** 拆出非空白 token 及其在原始串中的起点，保证正文可原样切片。 */
function tokenize(raw) {
  const tokens = [];
  const re = /\S+/g;
  let match;
  while ((match = re.exec(raw)) !== null) tokens.push({ text: match[0], start: match.index });
  return tokens;
}

/** 汇总前缀中已收集的开关，供正文与纯开关两条路径共用。 */
function collect(seen) {
  const flags = {};
  for (const name of TASK_FLAGS) if (seen.has(name)) flags[name] = true;
  const session = [...SESSION_FLAGS].filter((name) => seen.has(name));
  const maintenance = [...MAINTENANCE].filter((name) => seen.has(name));
  return { setup: seen.has('--setup'), flags, session, maintenance };
}

/**
 * 主题盘点分流：独立维护模式，可带可选主题（自由文本）。
 * 主题不限开关、不限正文；只与自身同用，其它开关一律拒绝，避免盘点
 * 顺带触发接入、评分、任务或会话级开关。
 */
function toCompile(topic, seen) {
  const others = [...seen].filter((name) => name !== COMPILE);
  if (others.length) return refuse('compile-with-extra');
  const text = topic === null || topic === undefined ? null : String(topic).trim();
  if (text !== null && text === '') return refuse('missing-body');
  return { kind: 'compile', topic: text };
}

/** 首个普通词起均为任务正文；校验已见开关与任务路径的兼容性。 */
function toTask(body, collected) {
  if (collected.setup) return refuse('setup-with-extra');
  if (collected.maintenance.length > 0) return refuse('maintenance-with-body');
  if (collected.session.length > 0) return refuse('mixed-scope');
  return {
    kind: 'task',
    body,
    noLoad: collected.flags['--no-load'] ?? false,
    noSave: collected.flags['--no-save'] ?? false,
    noRate: collected.flags['--no-rate'] ?? false,
  };
}

/** 只剩开关、没有正文时的分流：接入、维护、会话级或拒绝。 */
function toSwitchOnly(collected) {
  const extras = collected.maintenance.length > 0 || collected.session.length > 0
    || Object.keys(collected.flags).length > 0;
  if (collected.setup) {
    if (extras) return refuse('setup-with-extra');
    return { kind: 'setup' };
  }
  if (collected.maintenance.length > 0) {
    // 维护不混会话级或任务级开关；只有盘点与评分可组合，其余单用。
    if (collected.session.length > 0 || Object.keys(collected.flags).length > 0) return refuse('bad-combination');
    if (collected.maintenance.length === 2
      && !collected.maintenance.every((m) => m === '--grilling' || m === '--rate')) {
      return refuse('bad-combination');
    }
    if (collected.maintenance.length > 2) return refuse('bad-combination');
    return { kind: 'maintenance', modes: collected.maintenance.map((m) => m.slice(2)) };
  }
  if (collected.session.length > 0) {
    if (Object.keys(collected.flags).length > 0) return refuse('mixed-scope');
    return { kind: 'session', flags: collected.session.map((m) => m.slice(2)) };
  }
  if (Object.keys(collected.flags).length > 0) return refuse('task-needs-body');
  return refuse('bad-combination');
}

/** 解析 /psm 之后的完整原始串。raw 为空或只有空白时分流为帮助。 */
export function parseInvocation(raw = '') {
  if (String(raw ?? '').trim() === '') return { kind: 'help' };

  const tokens = tokenize(raw);
  const seen = new Set();
  for (const token of tokens) {
    if (token.text === '--') {
      const rest = raw.slice(token.start + 2).trim();
      if (rest === '') return refuse('missing-body');
      if (seen.has(COMPILE)) return toCompile(rest, seen);
      return toTask(rest, collect(seen));
    }
    if (!token.text.startsWith('-')) {
      if (seen.has(COMPILE)) return toCompile(raw.slice(token.start), seen);
      return toTask(raw.slice(token.start), collect(seen));
    }

    const long = SHORT_TO_LONG[token.text] ?? token.text;
    if (REMOVED.has(long)) return refuse('removed-switch', long);
    if (!KNOWN.has(long)) return refuse('unknown-switch', token.text);
    if (seen.has(long)) return refuse('bad-combination');
    seen.add(long);
  }
  if (seen.has(COMPILE)) return toCompile(null, seen);
  return toSwitchOnly(collect(seen));
}
