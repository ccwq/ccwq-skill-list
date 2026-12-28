// /psm --setup 的只读预检模块（spec §2–3，工单 05；接入范围按 §0.1 修订，工单 13）。
//
// 职责边界：
// - 只读：库状态探测（经 runCli 的 library-status）、根规则差异、接入中断凭据核对。
// - 不落任何文件：init、根规则写入与凭据写入都在确认后的执行阶段
//   （setup-runner.mjs）；本模块被拒绝或中途停止时现场保持原样。
//
// 接入顺序（spec §0.1/§3）：CLI init 建库并验证 → 写根规则。
// 不存在其他技能安装或验收步骤：PSM 不安装、查找、加载或调用其他技能，
// 不依赖随包快照；其他技能入口即使冲突也不阻塞 PSM 接入。
// 半初始化或损坏库只诊断，不补写或重置。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { dataRootIdentity, selectDataRoot } from './data-root.mjs';
import { loadInjectTemplate } from './inject-template.mjs';
import { parseCache } from './memory-cache.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ENTRY = path.join(here, 'memory.mjs');

/**
 * 库目录：单槽选址（4.0.0）——固定为 .psm/。凭据与库文件同槽，接入批准绑定
 * 实际目录。
 */
function libraryBase(projectRoot) {
  return selectDataRoot(projectRoot).dir;
}

/**
 * 当前标准根规则：一个 `<psm>…</psm>` 标签块（5.1.0 起）。
 * 内容来自模板 assets/psm-inject-tpl.md 的第一个独占行标签块（经
 * inject-template 归一化与渲染[[var]]）；模板缺失或非法时模块加载即抛错
 * 阻断接入。块只承担召回门槛与收尾入口，细节仍以 SKILL.md 为准；开闭标签
 * 各占一行，块内按条分行。已部署的单行句与旧名整段不在此列
 * （见 LEGACY_RULE_SENTENCES / OLD_RULE_TEXT）。
 */
export const RULE_BLOCK = loadInjectTemplate();

/**
 * 历史 <psm> 标准块：迁移到当前标准块须展示差异、获批才替换（与旧单行句
 * 同一迁移机制）。模板每次改动，旧块逐字归档于此。
 */
export const LEGACY_RULE_BLOCKS = [
  // 5.4.0 至 5.5.1：Wiki 维护约定内置前的标准块，仅用于已接入项目识别。
  [
    '<psm>',
    '召回分三途：',
    '- 显式调用（`/psm <任务正文>`、`$psm <任务正文>` 或加载本 skill）：先召回，后行事。',
    '- 用户明令查历史：径详查，不受召回门槛限制。',
    '- 普通任务：缺上下文信息（项目约定、内部术语、历史决策）且项目历史可能实质改变答案或下一步时，也可执行召回',
    '',
    '项目内部术语或缩写（含释义）、既有约定、可能复发之具体故障，皆为召回信号；任务繁杂、风险高、仅提项目名皆非。',
    '',
    '召回必经 PSM（显式调用或 `psm-cli.js recall --incremental -- <任务正文>`）。后续 `recall --known <id@version,...> -- <任务正文>` 跨问题传完整清单：将上次末行 `NEXT_KNOWN` 增量按编号合并到上次 `--known`，同号替换、新号追加、空增量保留。3 位版本区分大小写，原样复制。只保留同项目仍完整可见的正文，Compact、分叉、换项目或不确定时清空重来。禁止直接读写 `.psm/` 内除 `.psm/wiki/` 外之路径。缺库或读取失败，明示未使用项目记忆，继续任务。',
    '',
    '召回命中（输出含 `[编号][类型]` 记录头），即据所得作答，不再用 `grep`/`rg`/`find` 等文本搜索；确需核验，仅 read 已知路径之具体文件。',
    '',
    '事毕可请用户以 `/psm -g`、`/psm -r` 盘点、评分。若以 Matt 的 ea skill 行事，其 Wiki 须统一建于 `.psm/wiki/`，实现共同维护',
    '</psm>',
  ].join('\n'),
  // 5.2.x 版：增量召回接入前的标准模板块。
  [
    '<psm>',
    '召回分三途：',
    '- 显式调用（`/psm <任务正文>`、`$psm <任务正文>` 或加载本 skill）：先召回，后行事。',
    '- 用户明令查历史：径详查，不受召回门槛限制。',
    '- 普通任务：缺上下文信息（项目约定、内部术语、历史决策）且项目历史可能实质改变答案或下一步时，也可执行召回',
    '',
    '项目内部术语或缩写（含释义）、既有约定、可能复发之具体故障，皆为召回信号；任务繁杂、风险高、仅提项目名皆非。',
    '',
    '召回必经 PSM（显式调用或 `psm-cli.js recall -- <任务正文>`）；禁止直接读写 `.psm/` 内除 `.psm/wiki/` 外之路径。缺库或读取失败，明示未使用项目记忆，继续任务。',
    '',
    '召回命中（输出含 `[编号][类型]` 记录头），即据所得作答，不再用 `grep`/`rg`/`find` 等文本搜索；确需核验，仅 read 已知路径之具体文件。',
    '',
    '事毕可请用户以 `/psm -g`、`/psm -r` 盘点、评分。若以 Matt 的 ea skill 行事，其 Wiki 须统一建于 `.psm/wiki/`，实现共同维护',
    '</psm>',
  ].join('\n'),
  // 5.1.2 版（模板化前的最后硬编码块）。
  [
    '<psm>',
    '先判项目历史是否足以改变答案或下一步；否则不召回，不查索引、不读页。',
    '显式调用（`/psm <任务正文>`、`$psm <任务正文>` 或加载本 skill）先召回，用户明言查历史者径详查，余者依门槛自断；信号为项目内部术语或缩写（含「X 是什么」）、与既有约定直接相关、可能复发的具体故障，事繁、风险高、仅及项目名皆非信号。',
    '召回必经 psm（显式调用或 `psm-cli.js recall -- <任务正文>`）；不得直接读写 `.psm/` 下除 `.psm/wiki/` 外的路径；库缺或读取失败，则明言未用项目记忆而续事。',
    '召回命中（输出含 `[编号][类型]` 记录头）后直接作答，不再 grep/rg/find 等文本搜索；确需核验时只 read 已知路径的具体文件。',
    '事毕，可请用户以 `/psm -g`、`-r` 盘点与打分。',
    '</psm>',
  ].join('\n'),
  [
    '<psm>',
    '先判项目历史是否足以改变答案或下一步；否则不召回，不查索引、不读页。',
    '显式 `/psm <任务正文>` 先召回，用户明言查历史者径详查，余者依门槛自断；信号唯项目内部术语、与既有约定直接相关、可能复发的具体故障，事繁、风险高、仅及项目名皆非信号。',
    '召回必经 psm（`/psm <任务正文>` 或其 recall），不得以 rg/grep 搜或直读 `.psm/memory.md` 代之；库缺或读取失败，则明言未用项目记忆而续事。',
    '事毕，可请用户以 `/psm -g`、`-r` 盘点与打分。',
    '</psm>',
  ].join('\n'),
  // 更早的 4 行变体（无「先判…」行），曾在已接入项目中出现。
  [
    '<psm>',
    '显式 `/psm <任务正文>` 先召回，用户明言查历史者径详查，余者依门槛自断；信号唯项目内部术语、与既有约定直接相关、可能复发的具体故障，事繁、风险高、仅及项目名皆非信号。',
    '召回必经 psm（`/psm <任务正文>` 或其 recall），不得以 rg/grep 搜或直读 `.psm/memory.md` 代之；库缺或读取失败，则明言未用项目记忆而续事。',
    '事毕，可请用户以 `/psm -g`、`-r` 盘点与打分。',
    '</psm>',
  ].join('\n'),
  // 5.1.1 中间版一（含「术语或缩写含义」与 memory_search 限制，但未拆分命中后规则）。
  [
    '<psm>',
    '先判项目历史是否足以改变答案或下一步；否则不召回，不查索引、不读页。',
    '显式调用（`/psm <任务正文>`、`$psm <任务正文>` 或加载本 skill）先召回，用户明言查历史者径详查，余者依门槛自断；信号为项目内部术语或缩写（含「X 是什么」）、与既有约定直接相关、可能复发的具体故障，事繁、风险高、仅及项目名皆非信号。',
    '召回必经 psm（显式调用或 `psm-cli.js recall -- <任务正文>`），不得以 rg/grep 搜项目、直读 `.psm/memory.md` 或用 memory_search 等其它记忆工具代之；库缺或读取失败，则明言未用项目记忆而续事。',
    '事毕，可请用户以 `/psm -g`、`-r` 盘点与打分。',
    '</psm>',
  ].join('\n'),
  // 5.1.1 中间版二（含「术语或缩写含义」「.psm/wiki 例外」「命中后规则」，仍保留 memory_search 限制）。
  [
    '<psm>',
    '先判项目历史是否足以改变答案或下一步；否则不召回，不查索引、不读页。',
    '显式调用（`/psm <任务正文>`、`$psm <任务正文>` 或加载本 skill）先召回，用户明言查历史者径详查，余者依门槛自断；信号为项目内部术语或缩写（含「X 是什么」）、与既有约定直接相关、可能复发的具体故障，事繁、风险高、仅及项目名皆非信号。',
    '召回必经 psm（显式调用或 `psm-cli.js recall -- <任务正文>`）；不得直接读写 `.psm/` 下除 `.psm/wiki/` 外的路径，也不得用 memory_search 等其它记忆工具代替召回；库缺或读取失败，则明言未用项目记忆而续事。',
    '召回命中（输出含 `[编号][类型]` 记录头）后直接作答，不再 grep/rg/find 等文本搜索；确需核验时只 read 已知路径的具体文件。',
    '事毕，可请用户以 `/psm -g`、`-r` 盘点与打分。',
    '</psm>',
  ].join('\n'),
];

/**
 * 5.0.x 的单行标准提示句：门槛改写后的旧形态，5.1.0 起归入 legacy，
 * 迁移到标准标签块须展示差异、获批才替换。
 */
export const RULE_SENTENCE = '当项目历史可能实质改变答案或下一步时，使用 `psm` 读取相关项目经验，按需查阅关联 Wiki；用户明确要求查历史时直接详查；仅当用户明确要求并授权具体操作时保存或评分。';

/**
 * 已安装副本里逐字存在的旧版提示句（5.0.x 单行标准句，以及低噪声召回改造前的
 * 「无条件先查」规则）。迁移到标准标签块须展示差异、获批才替换——不静默改写
 * 既有项目规则，也不把旧句当作与新块等价（等价会跳过迁移，等于让旧规则留在项目里）。
 */
export const LEGACY_RULE_SENTENCES = [
  '开始非简单任务时，使用 `psm` 读取相关项目经验，按需查阅关联 Wiki；仅当用户明确要求并授权具体操作时保存或评分。',
  '开始非简单任务时，使用 `psm` 读取相关项目经验，按需查阅关联 Wiki；任务结束时，检查是否有值得保留的新结论。',
  RULE_SENTENCE,
];

/**
 * 标准标签块是否逐字在场：只容忍 CRLF/LF 行尾差异，任何内容改动都算漂移
 * （漂移按 conflict 处理、确认前零写入，不静默跳过）。
 */
export function hasRuleBlock(text) {
  return typeof text === 'string' && text.replace(/\r\n/g, '\n').includes(RULE_BLOCK);
}

/**
 * 旧名时代的根规则句（工单10，spec §6.2）：基线 4325aa4 根 README 同文，
 * 旧版独立安装时代的用户项目副本照抄这两行。识别到整段旧句时按「旧名替换
 * 差异」展示，确认后整段换成标准标签块；其他写法的旧引用仍走 conflict 确认。
 */
export const OLD_RULE_TEXT = '非简单项目任务开始时，读取相关项目记忆。\n任务结束后，只保存经过验证且可以复用的结论。记录范围包括事实、长期决策和避坑经验。';

/** 接入中断凭据的存放位置与文件名（库目录内，随库生命周期）。 */
export const RESUME_CREDENTIAL_FILE = 'setup-resume.json';

/** 凭据 targets 里非库文件的目标（根规则）。 */
const RESUME_NON_LIBRARY_TARGETS = ['root-rule'];

/** 凭据 targets 里拟由 init 创建的库内文件（含 5.1.2 起新增的库内 .gitignore）。 */
const RESUME_LIBRARY_TARGETS = ['config.yaml', 'memory.md', 'evidence.jsonl', '.gitignore'];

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
    path.join(base, '.gitignore'),
    path.join(projectRoot, 'AGENTS.md'),
  ];
  return targets.map((t) => containmentViolation(projectRoot, t)).filter((e) => e !== null);
}

/** 根规则冲突的保守判定：提到 PSM 相关词但没有完整标准块，视为需人工确认的差异。 */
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

/** 只读读取根规则并归类：缺失 / 等价 / 旧句替换 / 旧名替换 / 可追加 / 需人工确认。 */
function inspectRootRule(projectRoot) {
  const file = path.join(projectRoot, 'AGENTS.md');
  if (!fs.existsSync(file)) {
    return { path: file, state: 'missing', action: 'create', equivalent: false, conflict: false };
  }
  const text = fs.readFileSync(file, 'utf8');
  // 标准标签块逐字在场：重跑不重复追加（等价跳过）。
  if (hasRuleBlock(text)) {
    return { path: file, state: 'has-rule', action: 'skip', equivalent: true, conflict: false };
  }
  const normalizedText = text.replace(/\r\n/g, '\n');
  // 旧版 <psm> 标准块：展示差异，获批后替换为当前标准块。
  const legacyBlock = LEGACY_RULE_BLOCKS.find((block) => normalizedText.includes(block));
  if (legacyBlock) {
    return {
      path: file, state: 'legacy-rule', action: 'replace', equivalent: false, conflict: true,
      diffPreview: { old: legacyBlock, new: RULE_BLOCK },
      diffHint: '根规则仍是旧版 <psm> 标签块；确认后替换为当前标准标签块',
    };
  }
  const lines = text.split(/\r?\n/);
  // 旧版单句提示（5.0.x 单行标准句与更早的「无条件先查」规则）：与标准块不等价，
  // 展示替换差异，获批才改——不能让旧规则继续留在项目里。
  const legacy = lines.map((line) => line.trim()).find((line) => LEGACY_RULE_SENTENCES.includes(line));
  if (legacy) {
    return {
      path: file, state: 'legacy-rule', action: 'replace', equivalent: false, conflict: true,
      diffPreview: { old: legacy, new: RULE_BLOCK },
      diffHint: '根规则仍是旧版单行提示句；确认后整句替换为 psm 标准标签块',
    };
  }
  // 旧名时代整段规则（工单10）：展示替换差异，确认才改；确认前整体阻断。
  if (text.includes(OLD_RULE_TEXT)) {
    return {
      path: file, state: 'old-name', action: 'replace', equivalent: false, conflict: true,
      diffPreview: { old: OLD_RULE_TEXT, new: RULE_BLOCK },
      diffHint: '根规则仍是旧名时代的提示句；确认后整段替换为 psm 标准标签块',
    };
  }
  if (RULE_CONFLICT_PATTERN.test(text)) {
    // 手写规则有缺口、冲突、块被改动或不能判定等价：展示差异，确认前不写任何文件。
    return { path: file, state: 'conflict', action: 'confirm', equivalent: false, conflict: true, diffHint: '文件提到 PSM 相关词但缺少逐字完整的标准标签块，需人工核对差异' };
  }
  // 仅有无关规则：原样追加标准标签块。
  return { path: file, state: 'appendable', action: 'append', equivalent: false, conflict: false };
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
  // 旧版本可能遗留 backups/；保留读取兼容，但不再创建或使用。
  const declared = new Set([...targets, RESUME_CREDENTIAL_FILE, 'README.md', 'backups']);
  const unexpected = entries.filter((name) => !declared.has(name));
  if (unexpected.length > 0) {
    return { resumable: false, reason: `库目录含凭据之外的不明内容：${unexpected.join('、')}` };
  }
  return { resumable: true, reason: null };
}

/**
 * 生成 /psm --setup 的完整只读预检计划（原生接入，无技能安装步骤）。
 * options: { projectRoot, lockFiles?, runCli? }（lockFiles 仅保留兼容占位，原生接入不使用）
 * 返回 { version, projectRoot, order, library, rootRule, resume, blocked }。
 * PSM 不安装任何其他技能，其他技能入口冲突不阻塞 PSM。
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
  const libraryIgnore = planLibraryIgnore(projectRoot);
  const readme = planReadme(projectRoot);

  const blocked = containment.length > 0
    || libraryAction === 'diagnose-only'
    || libraryIgnore.action === 'refuse'
    || readme.action === 'refuse'
    // 旧名替换（工单10）与冲突规则同为「确认前零写入」的确认类动作。
    || rootRuleAction === 'confirm'
    || rootRuleAction === 'replace';

  return {
    version: 2,
    projectRoot,
    order: ['init', 'library-ignore', 'readme', 'root-rule'],
    // 旧候选报告（工单10）：接入提示未审数量和位置；不以清空为接入条件，
    // 不自动召回、批准、删除或改写旧候选文件，不迁移数据目录。
    legacyCandidates: inspectLegacyCandidates(projectRoot, library.state),
    library: {
      state: library.state, label: library.label, action: libraryAction,
      // 所选库目录：单槽选址结果；接入批准绑定此目录。
      base: libraryBase(projectRoot),
      identity: dataRootIdentity(projectRoot),
      reasons: [...library.reasons, ...containment],
    },
    rootRule: { ...rootRule, state: rootRuleState, action: rootRuleAction },
    resume: { ...resume, check: resumeCheck },
    // 库内 .gitignore 计划（5.1.2）：缺失才创建；已有普通文件原样保留。
    libraryIgnore,
    // 库内说明文件计划（spec §3.5/§3.6）：确认后创建缺项，或更新已有普通文件。
    readme,
    containment,
    blocked,
  };
}

/**
 * 库内 .gitignore 计划（5.1.2）：
 * - 缺失 → 计划创建（存量库补写、新库由 init 一并生成）。
 * - 已存在普通文件 → 计划跳过，原字节保留，不追加、不覆盖。
 * - 非常规文件（链接等）→ 计划 'refuse'，不得覆盖并阻断接入。
 * 只读判定，不写任何文件。
 */
function planLibraryIgnore(projectRoot) {
  const file = path.join(libraryBase(projectRoot), '.gitignore');
  try {
    if (!fs.lstatSync(file).isFile()) return { path: file, action: 'refuse', reason: '已存在但不是普通文件，不覆盖' };
  } catch (error) {
    if (error.code === 'ENOENT') return { path: file, action: 'create' };
    return { path: file, action: 'refuse', reason: `状态不可读：${error.message}` };
  }
  return { path: file, action: 'skip' };
}

/**
 * 库内 README 计划（spec §3.5/§3.6，工单 14）：
 * - 缺失 → 计划在所选库内创建（预览须展示是否补说明）。
 * - 已存在普通文件 → 计划更新为当前模板（预览须展示更新动作）。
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
  return { path: file, action: 'update' };
}
