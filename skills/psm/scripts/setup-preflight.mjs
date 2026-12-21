// /psm --setup 的只读预检模块（spec §2–3，工单 05；接入范围按 §0.1 修订，工单 13）。
//
// 职责边界：
// - 只读：库状态探测（经 runCli 的 library-status）、根规则差异、接入中断凭据核对。
// - 不落任何文件：init、根规则写入与凭据写入都在确认后的执行阶段
//   （setup-runner.mjs）；本模块被拒绝或中途停止时现场保持原样。
//
// 接入顺序（spec §0.1/§3）：CLI init 建库并验证 → 写根规则。
// 不存在其他技能安装或验收步骤：PSM 不安装、查找、加载或调用 chief-of-staff，
// 不依赖随包快照；其他技能入口即使冲突也不阻塞 PSM 接入。
// 半初始化或损坏库只诊断，不补写或重置。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { dataRootIdentity, selectDataRoot } from './data-root.mjs';
import { parseCache } from './memory-cache.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ENTRY = path.join(here, 'memory.mjs');

/**
 * 库目录（工单 14）：统一选址——已有旧目录就沿用旧槽，没有旧目录才选 .psm/；
 * 两者并存用旧。凭据与库文件同槽，接入批准绑定实际目录。
 */
function libraryBase(projectRoot) {
  return selectDataRoot(projectRoot).dir;
}

/** 新接入只提示召回；已部署的上一版提示保留原样。 */
export const RULE_SENTENCE = '开始非简单任务时，使用 `psm` 读取相关项目经验，按需查阅关联 Wiki；仅当用户明确要求并授权具体操作时保存或评分。';
const PREVIOUS_RULE_SENTENCE = '开始非简单任务时，使用 `psm` 读取相关项目经验，按需查阅关联 Wiki；任务结束时，检查是否有值得保留的新结论。';

/**
 * 旧名时代的根规则句（工单10，spec §6.2）：基线 4325aa4 根 README 同文，
 * 旧版独立安装时代的用户项目副本照抄这两行。识别到整段旧句时按「旧名替换
 * 差异」展示，确认后整段换成标准提示句；其他写法的旧引用仍走 conflict 确认。
 */
export const OLD_RULE_TEXT = '非简单项目任务开始时，读取相关项目记忆。\n任务结束后，只保存经过验证且可以复用的结论。记录范围包括事实、长期决策和避坑经验。';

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
  const base = libraryBase(projectRoot);
  const targets = [
    base,
    path.join(base, RESUME_CREDENTIAL_FILE),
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

/**
 * 旧候选独立性报告（spec §6.1，工单10，只读）：
 * - 旧 cache.jsonl 与正式库可确认相互独立（正式三文件齐备、cache 整体可解析）
 *   时报告未审 pending 数量与位置；不以清空为接入条件，不自动召回/批准/删除。
 * - cache.jsonl 缺失或为空 → count 0，独立成立。
 * - cache 损坏（解析失败）或正式库不可读 → independence/count 为 null（unknown
 *   不猜），只报位置与原因；报告性质，不作为阻断条件。
 */
function inspectLegacyCandidates(projectRoot, libraryState = 'valid') {
  const base = libraryBase(projectRoot);
  const file = path.join(base, 'cache.jsonl');
  const report = { independent: null, count: null, file, reason: null };
  // 未审诊断以可信 valid 库为前提（合入阻断2）：坏库、半初始化等不可安全使用
  // 的库上不读候选，只报位置；探测异常同样不读。
  if (libraryState !== 'valid') {
    return { ...report, reason: `库状态为 ${libraryState}，不可安全读取旧候选；只报位置不报数量` };
  }
  let raw = null;
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    // 候选文件必须落在所选库内的普通文件：链接（含指向库内者）与非常规文件
    // 一律拒绝读取——不跟随、不解析，只报位置。
    if (stat && !stat.isFile()) {
      return { ...report, reason: '旧候选文件不是普通文件（符号链接或非常规），拒绝读取；只报位置不报数量' };
    }
    raw = stat ? fs.readFileSync(file, 'utf8') : '';
  } catch (error) {
    return { ...report, reason: `旧候选文件不可读取：${error.message}` };
  }
  let entries;
  try {
    entries = parseCache(raw);
  } catch (error) {
    return { ...report, reason: `旧候选文件无法整体解析（${error.message}）；只报位置不报数量` };
  }
  // 正式库三文件齐备且可解析（经 library-status 的 valid 判定已在上游覆盖库状态；
  // 这里保守复核文件存在性：不齐备时独立不可确认，不猜）。
  const required = ['memory.md', 'evidence.jsonl', 'config.yaml'];
  const missing = required.filter((f) => { try { return !fs.statSync(path.join(base, f)).isFile(); } catch { return true; } });
  if (missing.length) {
    return { ...report, reason: `正式库文件不全（缺 ${missing.join('、')}）；与旧候选的独立性不可确认` };
  }
  return { ...report, independent: true, count: entries.filter((entry) => entry.status === 'pending').length, reason: null };
}

/** 只读读取根规则并归类：缺失 / 等价 / 旧名替换 / 可追加 / 需人工确认。 */
function inspectRootRule(projectRoot) {
  const file = path.join(projectRoot, 'AGENTS.md');
  if (!fs.existsSync(file)) {
    return { path: file, state: 'missing', action: 'create', equivalent: false, conflict: false };
  }
  const text = fs.readFileSync(file, 'utf8');
  const hasSentence = text.split(/\r?\n/).some((line) => [RULE_SENTENCE, PREVIOUS_RULE_SENTENCE].includes(line.trim()));
  if (hasSentence) {
    return { path: file, state: 'has-rule', action: 'skip', equivalent: true, conflict: false };
  }
  // 旧名时代整段规则（工单10）：展示替换差异，确认才改；确认前整体阻断。
  if (text.includes(OLD_RULE_TEXT)) {
    return {
      path: file, state: 'old-name', action: 'replace', equivalent: false, conflict: true,
      diffPreview: { old: OLD_RULE_TEXT, new: RULE_SENTENCE },
      diffHint: '根规则仍是旧名时代的提示句；确认后整段替换为 psm 标准提示句',
    };
  }
  if (RULE_CONFLICT_PATTERN.test(text)) {
    // 手写规则有缺口、冲突或不能判定等价：展示差异，确认前不写任何文件。
    return { path: file, state: 'conflict', action: 'confirm', equivalent: false, conflict: true, diffHint: '文件提到 PSM 相关词但缺少标准提示句，需人工核对差异' };
  }
  // 仅有无关规则：原样追加标准提示句。
  return { path: file, state: 'appendable', action: 'append', equivalent: false, conflict: false };
}

/**
 * 其他位置的旧名引用只报告不代改（工单10，spec §6.2）。
 * 扫描范围：项目内文本文件。跳过：两个数据槽（所选库目录与另一槽 .psm/）、
 * 根 AGENTS.md（走 rootRule 的替换差异，确认才改）、.git、node_modules 与
 * 二进制黑名单后缀。命中旧名 `project-self-memory` 即记录路径；内容不读入
 * 计划，只报位置。其他项目规则/文档/脚本里的旧名引用保留报告。
 */
function inspectOldNameReferences(projectRoot) {
  const base = libraryBase(projectRoot);
  // 两个数据槽都跳（合入阻断3）：库内数据不是「仍生效的旧名引用」，另一槽
  // 未被选址选中时同样只报告数据目录本身（§2.1），不逐文件列举。
  const skipDirs = new Set(['.git', 'node_modules', path.basename(base), '.psm']);
  const skipFiles = new Set([path.join(projectRoot, 'AGENTS.md')]);
  const binarySuffix = /\.(png|jpe?g|gif|ico|zip|gz|tgz|7z|exe|dll|pdf|woff2?|ttf|eot|mp[34]|webm|lock|bin)$/i;
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > 6 || hits.length >= 64) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (hits.length >= 64) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || binarySuffix.test(entry.name) || skipFiles.has(full)) continue;
      let text = null;
      try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
      if (typeof text === 'string' && text.includes('project-self-memory')) hits.push({ path: full });
    }
  };
  walk(projectRoot, 0);
  return hits;
}

/** 读取并解析接入中断凭据；只读，任何不符都按「无可用凭据」处理。 */
function inspectResumeCredential(projectRoot) {
  const file = path.join(libraryBase(projectRoot), RESUME_CREDENTIAL_FILE);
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
  const base = libraryBase(projectRoot);
  if (credential.library_identity !== dataRootIdentity(projectRoot)) {
    return { resumable: false, reason: '接入凭据与当前库目录身份不匹配' };
  }
  const entries = fs.existsSync(base) ? fs.readdirSync(base) : [];
  // 凭据 targets 内的文件属预期进度（init 可能已写完一部分）；README 只会在库验证后写入。
  const declared = new Set([...targets, RESUME_CREDENTIAL_FILE, 'README.md']);
  const unexpected = entries.filter((name) => !declared.has(name));
  if (unexpected.length > 0) {
    return { resumable: false, reason: `库目录含凭据之外的不明内容：${unexpected.join('、')}` };
  }
  return { resumable: true, reason: null };
}

/**
 * 生成 /psm --setup 的完整只读预检计划（原生接入，无技能安装步骤）。
 * options: { projectRoot, lockFiles?, runCli? }（lockFiles 仅保留兼容占位，原生接入不使用）
 * 返回 { version, projectRoot, order, install, library, rootRule, resume, blocked }。
 * install 恒为 null：PSM 不安装任何其他技能，其他技能入口冲突不阻塞 PSM。
 * blocked=true 表示库处于只诊断状态或包含性失败，接入停止且不做任何写入。
 * 半初始化库若凭据核对通过（同一次接入中断、无不明内容），library.action 允许
 * 'resume'（补缺）——spec §2「半初始化仅符合续建条件时补缺」。
 */
export function planSetup({ projectRoot, lockFiles = [], runCli = defaultRunCli } = {}) {
  if (!projectRoot) throw new Error('planSetup 需要 projectRoot');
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

  const blocked = containment.length > 0
    || libraryAction === 'diagnose-only'
    // 旧名替换（工单10）与冲突规则同为「确认前零写入」的确认类动作。
    || rootRuleAction === 'confirm'
    || rootRuleAction === 'replace';

  return {
    version: 2,
    projectRoot,
    order: ['init', 'readme', 'root-rule'],
    install: null,
    // 旧候选报告（工单10）：接入提示未审数量和位置；不以清空为接入条件，
    // 不自动召回、批准、删除或改写旧候选文件，不迁移数据目录。
    legacyCandidates: inspectLegacyCandidates(projectRoot, library.state),
    // 其他位置旧名引用（工单10，spec §6.2）：只报告位置，不代改。
    oldNameReferences: inspectOldNameReferences(projectRoot),
    library: {
      state: library.state, label: library.label, action: libraryAction,
      // 所选库目录（工单 14）：统一选址结果；接入批准绑定此目录。
      base: libraryBase(projectRoot),
      identity: dataRootIdentity(projectRoot),
      coexistence: library.coexistence ?? null,
      reasons: [...library.reasons, ...containment],
    },
    rootRule: { ...rootRule, state: rootRuleState, action: rootRuleAction },
    resume: { ...resume, check: resumeCheck },
    // 库内说明文件计划（spec §3.5/§3.6）：确认后才新建，已有文件不覆盖。
    readme: planReadme(projectRoot),
    containment,
    blocked,
  };
}

/**
 * 库内 README 计划（spec §3.5/§3.6，工单 14）：
 * - 缺失 → 计划在所选库内创建（预览须展示是否补说明）。
 * - 已存在 → 计划跳过，原字节保留，不覆盖。
 * - 非常规文件（非普通文件）→ 计划 'refuse'，不得覆盖。
 * 只读判定，不写任何文件。
 */
function planReadme(projectRoot) {
  const file = path.join(libraryBase(projectRoot), 'README.md');
  try {
    if (!fs.lstatSync(file).isFile()) return { path: file, action: 'refuse', reason: '已存在但不是普通文件，不覆盖' };
  } catch (error) {
    if (error.code === 'ENOENT') return { path: file, action: 'create' };
    return { path: file, action: 'refuse', reason: `状态不可读：${error.message}` };
  }
  return { path: file, action: 'skip' };
}
