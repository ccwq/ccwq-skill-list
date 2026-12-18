// /psm --setup 的只读预检模块（spec §2–3，工单 05）。
//
// 职责边界：
// - 只读：库状态探测（经 runCli 的 library-status）、双入口安装计划（复用
//   chief-installer.planInstall，其本身就只读）、根规则差异、接入中断凭据核对。
// - 不落任何文件：安装、init、根规则写入与凭据写入都在确认后的执行阶段
//   （setup-runner.mjs）；本模块被拒绝或中途停止时现场保持原样。
//
// 接入顺序（spec §3）：安装并验收双入口 → CLI init 建库并验证 → 写根规则。
// 安装失败不新建库、不写根规则；半初始化或损坏库只诊断，不补写或重置。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { loadManifest, planInstall } from './chief-installer.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ENTRY = path.join(here, 'memory.mjs');

/** 拟写入根规则的标准提示句（spec §1 定稿文案，一字不改）。 */
export const RULE_SENTENCE = '开始非简单任务时，使用 `psm` 读取相关项目经验，按需查阅关联 Wiki；任务结束时，检查是否有值得保留的新结论。';

/** 接入中断凭据的存放位置与文件名（库目录内，随库生命周期）。 */
export const RESUME_CREDENTIAL_FILE = 'setup-resume.json';

/** 凭据 targets 里非库文件的目标（根规则）。 */
const RESUME_NON_LIBRARY_TARGETS = ['root-rule'];

/** 凭据 targets 里拟由 init 创建的核心库文件。 */
const RESUME_LIBRARY_TARGETS = ['config.yaml', 'memory.md', 'evidence.jsonl'];

/**
 * 物理包含性复核：目标路径的物理位置必须落在项目根内。
 * 路径形态合法（如指向项目内名字）但经链接落到项目外时同样拦截——
 * 返回错误描述；在项目内返回 null。
 */
function containmentViolation(projectRoot, target) {
  const rootReal = fs.realpathSync.native(projectRoot);
  let current = path.resolve(target);
  // 沿物理存在链找最近的真实祖先，再解析链接看它落在哪里。
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
      if (real === rootReal || real.startsWith(rootWithSep)) return null;
      return `目标物理位置在项目外：${target} → ${real}`;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return `目标物理位置无法解析：${target}`;
      current = parent;
    }
  }
}

/** 接入涉及的所有潜在写入目标的包含性复核（任何一项越界即阻断）。 */
function checkContainment(projectRoot) {
  const targets = [
    path.join(projectRoot, '.project-self-memory'),
    path.join(projectRoot, '.project-self-memory', RESUME_CREDENTIAL_FILE),
    path.join(projectRoot, 'AGENTS.md'),
  ];
  return targets.map((t) => containmentViolation(projectRoot, t)).filter((e) => e !== null);
}

/** 根规则冲突的保守判定：提到 PSM 相关词但不是标准句，视为需人工确认的差异。 */
const RULE_CONFLICT_PATTERN = /(psm|project-self-memory|项目经验)/i;

/** 默认 runner：参数数组直调源码入口，无 shell 拼接（与 MemorySession 同一安全边界）。 */
function defaultRunCli({ args }) {
  const stdout = execFileSync(process.execPath, [SOURCE_ENTRY, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return { stdout, stderr: '', status: 0 };
}

/** 只读探测库状态：解析 library-status 的 JSON 输出。 */
function probeLibrary(projectRoot, runCli) {
  const result = runCli({ args: ['library-status', '--project-root', projectRoot] });
  if (result.status !== 0) {
    throw new Error(`library-status 探测失败（status=${result.status}）：${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout);
}

/** 只读读取根规则并归类：缺失 / 等价 / 可追加 / 需人工确认。 */
function inspectRootRule(projectRoot) {
  const file = path.join(projectRoot, 'AGENTS.md');
  if (!fs.existsSync(file)) {
    return { path: file, state: 'missing', action: 'create', equivalent: false, conflict: false };
  }
  const text = fs.readFileSync(file, 'utf8');
  const hasSentence = text.split(/\r?\n/).some((line) => line.trim() === RULE_SENTENCE);
  if (hasSentence) {
    return { path: file, state: 'has-rule', action: 'skip', equivalent: true, conflict: false };
  }
  if (RULE_CONFLICT_PATTERN.test(text)) {
    // 手写规则有缺口、冲突或不能判定等价：展示差异，确认前不写任何文件。
    return { path: file, state: 'conflict', action: 'confirm', equivalent: false, conflict: true, diffHint: '文件提到 PSM 相关词但缺少标准提示句，需人工核对差异' };
  }
  // 仅有无关规则：原样追加标准提示句。
  return { path: file, state: 'appendable', action: 'append', equivalent: false, conflict: false };
}

/** 读取并解析接入中断凭据；只读，任何不符都按「无可用凭据」处理。 */
function inspectResumeCredential(projectRoot) {
  const file = path.join(projectRoot, '.project-self-memory', RESUME_CREDENTIAL_FILE);
  if (!fs.existsSync(file)) return { path: file, credential: null };
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { path: file, credential: null, readable: false, reason: `凭据不可解析：${error.message}` };
  }
  if (parsed?.version !== 2 || typeof parsed.stage !== 'string' || !parsed.targets || !parsed.expected) {
    return { path: file, credential: null, readable: false, reason: '凭据结构不被识别' };
  }
  return { path: file, credential: parsed, readable: true };
}

/**
 * 恢复核对（只读）：凭据必须证明「同一次接入中断」，且库目录里除凭据外
 * 无不明内容。返回 { resumable, reason }；缺凭据、阶段不符或含不明内容均不可续建。
 */
function checkResumable(projectRoot, credential) {
  if (!credential) return { resumable: false, reason: '无接入中断凭据' };
  if (credential.version !== 2 || credential.stage !== 'awaiting-library') {
    return { resumable: false, reason: `凭据版本或阶段不匹配：v${credential.version ?? '?'}/${credential.stage ?? '未知'}` };
  }
  const targets = Array.isArray(credential.targets) ? credential.targets : [];
  const expectedTargets = [...RESUME_LIBRARY_TARGETS, ...RESUME_NON_LIBRARY_TARGETS];
  if (JSON.stringify([...targets].sort()) !== JSON.stringify([...expectedTargets].sort())) {
    return { resumable: false, reason: '凭据目标清单与本次计划不一致' };
  }
  const base = path.join(projectRoot, '.project-self-memory');
  const entries = fs.existsSync(base) ? fs.readdirSync(base) : [];
  // 凭据 targets 内的文件属预期进度（init 可能已写完一部分）；其余条目是不明内容。
  const declared = new Set([...targets, RESUME_CREDENTIAL_FILE]);
  const unexpected = entries.filter((name) => !declared.has(name));
  if (unexpected.length > 0) {
    return { resumable: false, reason: `库目录含凭据之外的不明内容：${unexpected.join('、')}` };
  }
  return { resumable: true, reason: null };
}

/**
 * 生成 /psm --setup 的完整只读预检计划。
 * options: { projectRoot, snapshotRoot, lockFiles?, runCli? }
 * 返回 { version, projectRoot, order, install, library, rootRule, resume, blocked }。
 * blocked=true 表示快照校验失败或库处于只诊断状态，接入停止且不做任何写入。
 * 半初始化库若凭据核对通过（同一次接入中断、无不明内容），library.action 允许
 * 'resume'（补缺）——spec §2「半初始化仅符合续建条件时补缺」。
 */
export function planSetup({ projectRoot, snapshotRoot, lockFiles = [], runCli = defaultRunCli } = {}) {
  if (!projectRoot || !snapshotRoot) throw new Error('planSetup 需要 projectRoot 与 snapshotRoot');
  const manifest = loadManifest(snapshotRoot);
  const install = planInstall({ projectRoot, snapshotRoot, manifest, lockFiles });
  const library = probeLibrary(projectRoot, runCli);
  const rootRule = inspectRootRule(projectRoot);
  const resume = inspectResumeCredential(projectRoot);

  const resumeCheck = checkResumable(projectRoot, resume.credential);
  // 物理包含性：库槽、凭据与根规则任一经链接落到项目外即整体阻断（零写入）。
  const containment = checkContainment(projectRoot);
  // 包含性失败时联动压级：库动作与根规则都不再给出可写计划，宿主展示一致。
  const contained = containment.length === 0;

  const libraryAction = contained ? {
    missing: 'init',
    valid: 'reuse',
    half_initialized: resumeCheck.resumable ? 'resume' : 'diagnose-only',
    corrupt: 'diagnose-only',
  }[library.state] || 'diagnose-only' : 'diagnose-only';

  const rootRuleContained = contained || !containment.some((e) => e.includes('AGENTS.md'));
  const rootRuleState = rootRuleContained ? rootRule.state : 'conflict';
  const rootRuleAction = rootRuleContained ? rootRule.action : 'confirm';

  const blocked = install.blocked
    || containment.length > 0
    || libraryAction === 'diagnose-only'
    || rootRuleAction === 'confirm';

  return {
    version: 1,
    projectRoot,
    order: ['install', 'init', 'root-rule'],
    install,
    library: { state: library.state, label: library.label, action: libraryAction, reasons: [...library.reasons, ...containment] },
    rootRule: { ...rootRule, state: rootRuleState, action: rootRuleAction },
    resume: { ...resume, check: resumeCheck },
    containment,
    blocked,
  };
}
