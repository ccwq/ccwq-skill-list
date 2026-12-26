// /psm --setup 的确认后执行与中断恢复模块（spec §3，工单 05；接入范围按 §0.1 修订，工单 13）。
//
// 职责边界：
// - confirmed: false（或未提供批准计划）→ 只读：返回预检计划供宿主展示，零写入。
// - confirmed: true 必须携带 approvedPlan（用户看到的那份计划，含根规则内容快照）；
//   执行前重出预检做批准绑定核对：根规则状态与内容、库动作、包含性
//   任一失配即拒绝——动作分类未变也拒（绑定的是文件内容，不是分类）。
// - 按「init 建库验证 → 写根规则」顺序执行（spec §0.1：不存在其他技能安装或
//   验收步骤）；建库走 setup 专用通道（init --no-gitignore），不增删 .gitignore
//   （spec §3.4）；legacy 裸 init 不变。
// - 凭据（.psm/setup-resume.json，v2）记 targets 与逐文件预期
//   SHA-256（来自同一确定性初始化器 init --dry-run），不存任务内容或授权；成功清除。
// - 恢复前核对：凭据版本/阶段、已有文件逐字节摘要、targets 外路径——任一不符
//   只诊断，不补写或重置。
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  planSetup,
  RESUME_CREDENTIAL_FILE,
  OLD_RULE_TEXT,
  RULE_BLOCK,
  LEGACY_RULE_BLOCKS,
  hasRuleBlock,
  LEGACY_RULE_SENTENCES,
} from './setup-preflight.mjs';
import { dataRootIdentity } from './data-root.mjs';
import { renderLibraryReadme } from './readme-template.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ENTRY = path.join(here, 'memory.mjs');

function credentialPath(base) {
  return path.join(base, RESUME_CREDENTIAL_FILE);
}

function assertLibraryIdentity(projectRoot, expected) {
  if (!expected || dataRootIdentity(projectRoot) !== expected) {
    throw new Error('所选库目录已变化或不可用，须重新预览并确认');
  }
}

/** 默认 runner：参数数组直调源码入口，无 shell 拼接。 */
function defaultRunCli({ args }) {
  const stdout = execFileSync(process.execPath, [SOURCE_ENTRY, ...args], { encoding: 'utf8' });
  return { stdout, stderr: '', status: 0 };
}

/** 预期落盘的核心库文件（与 init --dry-run 输出的 targets 一致；含 5.1.2 库内 .gitignore）。 */
const EXPECTED_LIBRARY_FILES = ['config.yaml', 'memory.md', 'evidence.jsonl', '.gitignore'];

function sha256Of(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** 根规则文件当前内容（供内容快照与绑定比对）。 */
function ruleTextAt(projectRoot) {
  const file = path.join(projectRoot, 'AGENTS.md');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

/**
 * 预检计划带根规则内容快照（contentAtPlan）：宿主展示给用户的就是这份计划，
 * 批准绑定据此做逐字节比对。只读信息，不含授权。
 */
export function planSetupWithSnapshot(options) {
  const plan = planSetup(options);
  return {
    ...plan,
    rootRule: { ...plan.rootRule, contentAtPlan: ruleTextAt(options?.projectRoot) },
  };
}

/**
 * 批准绑定核对：重出一次只读预检，逐项与用户看到的计划比对。
 * 任一失配即拒绝——即使动作分类（append/create/skip）仍然成立。
 */
function checkApprovalBinding(projectRoot, approvedPlan, runCli, lockFiles) {
  const current = planSetupWithSnapshot({ projectRoot, lockFiles, runCli });
  const reasons = [];
  if (current.rootRule.state !== approvedPlan.rootRule.state
    || current.rootRule.action !== approvedPlan.rootRule.action) {
    reasons.push(`根规则差异已变化：展示时 ${approvedPlan.rootRule.state}/${approvedPlan.rootRule.action}，现场 ${current.rootRule.state}/${current.rootRule.action}`);
  }
  if (current.library.action !== approvedPlan.library.action) {
    reasons.push(`库状态已变化：展示时 ${approvedPlan.library.state}/${approvedPlan.library.action}，现场 ${current.library.state}/${current.library.action}`);
  }
  // 选址漂移（工单 14）：展示时绑定的库目录与现场不一致即拒绝——授权不转到另一库。
  if (!approvedPlan.library?.identity || current.library.identity !== approvedPlan.library.identity) {
    reasons.push(`所选库目录已变化：展示时 ${approvedPlan.library.base}，现场 ${current.library.base}；不把原授权转到另一库`);
  }
  // README 计划变化：展示时缺文件、现场已存在（或反之）时按现场重新预览，不静默覆盖。
  if ((approvedPlan.readme?.action ?? null) !== (current.readme?.action ?? null)) {
    reasons.push(`库内说明文件计划已变化：展示时 ${approvedPlan.readme?.action ?? '无'}，现场 ${current.readme?.action ?? '无'}`);
  }
  // 库内 .gitignore 计划变化（缺失→已出现或反之）：同样须重新预览。
  if ((approvedPlan.libraryIgnore?.action ?? null) !== (current.libraryIgnore?.action ?? null)) {
    reasons.push(`库内 .gitignore 计划已变化：展示时 ${approvedPlan.libraryIgnore?.action ?? '无'}，现场 ${current.libraryIgnore?.action ?? '无'}`);
  }
  // 展示与现场的内容逐字节比对：分类相同的 append 也可能落在不同字节上。
  // 批准计划必须携带 contentAtPlan（缺文件时为 null），缺失即视为无效批准计划。
  const hasContentSnapshot = approvedPlan.rootRule
    && Object.prototype.hasOwnProperty.call(approvedPlan.rootRule, 'contentAtPlan');
  if (!hasContentSnapshot) {
    reasons.push('批准计划缺少根规则内容快照（contentAtPlan）；须用 planSetupWithSnapshot 生成批准计划');
  } else if (ruleTextAt(projectRoot) !== approvedPlan.rootRule.contentAtPlan) {
    reasons.push('根规则文件内容与展示差异时不一致（批准绑定的是文件内容）');
  }
  if ((current.containment || []).length > 0) {
    reasons.push(...current.containment.map((e) => `包含性复核失败：${e}`));
  }
  return { bound: reasons.length === 0, reasons, current };
}

/** 经 init --dry-run 取同一确定性初始化器的预期摘要（只读，零写入）。 */
function expectedLibraryDigests(projectRoot, runCli) {
  const result = runCli({ args: ['init', '--dry-run', '--project-root', projectRoot] });
  if (result.status !== 0) throw new Error(`init --dry-run 失败（status=${result.status}）：${result.stderr || result.stdout}`);
  const plan = JSON.parse(result.stdout);
  return new Map(plan.targets.map((t) => [t.path, t.sha256]));
}

/** 写临时接入凭据：targets + 逐文件预期 SHA-256（不含任务内容或授权）。 */
function writeCredential(projectRoot, base, identity, runCli) {
  const digests = expectedLibraryDigests(projectRoot, runCli);
  assertLibraryIdentity(projectRoot, identity);
  if (JSON.parse(identity)[4] === 'missing') fs.mkdirSync(base);
  const created = dataRootIdentity(projectRoot);
  const [chosen, physical] = created ? JSON.parse(created) : [];
  if (chosen !== base || physical !== JSON.parse(identity)[1]) {
    throw new Error('库目录创建后选址变化，须重新预览并确认');
  }
  const file = credentialPath(base);
  fs.writeFileSync(file, JSON.stringify({
    version: 2,
    stage: 'awaiting-library',
    targets: [...EXPECTED_LIBRARY_FILES, 'root-rule'],
    expected: Object.fromEntries(digests),
    rule_block: RULE_BLOCK,
    library_identity: created,
  }, null, 2), { flag: 'wx' });
  return created;
}

function clearCredential(base) {
  const file = credentialPath(base);
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

/** 根规则写入：create / append / replace 都走这里；写入前复核差异仍成立。 */
function writeRootRule(projectRoot, expectAction) {
  const file = path.join(projectRoot, 'AGENTS.md');
  const current = ruleTextAt(projectRoot) ?? '';
  // 标准标签块逐字在场即跳过（重跑不重复追加）。
  if (hasRuleBlock(current)) return 'skip';
  if (expectAction === 'create' && current.trim() !== '') {
    throw new Error('根规则现场与计划不符：计划为新建但文件已出现，拒绝写入');
  }
  if (expectAction === 'append' && current.trim() === '') {
    throw new Error('根规则现场与计划不符：计划为追加但文件已消失，拒绝写入');
  }
  // 旧名替换（工单10）与旧版提示句迁移（低噪声召回）：只换旧句为标准标签块，
  // 其余内容逐字节保留；现场已不含旧句时授权不转移（须重新预览）。
  // 替换用函数形式，避免块内字符被当作替换模式解释。
  if (expectAction === 'replace') {
    const normalized = current.replace(/\r\n/g, '\n');
    const legacyBlock = LEGACY_RULE_BLOCKS.find((block) => normalized.includes(block));
    if (legacyBlock) {
      fs.writeFileSync(file, normalized.replace(legacyBlock, () => RULE_BLOCK));
      return 'replace';
    }
    const legacy = LEGACY_RULE_SENTENCES.find((sentence) => current.includes(sentence));
    if (legacy) {
      fs.writeFileSync(file, current.replace(legacy, () => RULE_BLOCK));
      return 'replace';
    }
    if (!current.includes(OLD_RULE_TEXT)) {
      throw new Error('根规则现场与计划不符：旧名规则已不存在，须重新预览，不沿用替换授权');
    }
    fs.writeFileSync(file, current.replace(OLD_RULE_TEXT, () => RULE_BLOCK));
    return 'replace';
  }
  const next = current.trim()
    ? `${current.replace(/\s*$/, '\n')}${RULE_BLOCK}\n`
    : `${RULE_BLOCK}\n`;
  fs.writeFileSync(file, next);
  return expectAction;
}

/**
 * 返回安全的库内 backups 目录。README 更新不得沿符号链接写到库外。
 */
function ensureBackupDirectory(base) {
  const backups = path.join(base, 'backups');
  let stat;
  try {
    stat = fs.lstatSync(backups);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(backups);
    stat = fs.lstatSync(backups);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('库内 backups 已存在但不是普通目录，拒绝写入');
  }
  return backups;
}

/**
 * 生成不覆盖已有文件的 README 备份名。时间戳配合随机后缀保证连续更新也不复用
 * 目标名；`wx` 仍是最后一道冲突门禁，冲突时直接失败，不改写旧备份。
 */
function readmeBackupPath(backups) {
  return path.join(backups, `README.md.bak-${Date.now()}-${process.pid}-${crypto.randomUUID()}`);
}

/**
 * 库内 README 写入（spec §3.5/§3.6，工单 14）：
 * 缺失时创建；已有普通文件更新为当前模板，并先在同一库的 backups 目录中以
 * 独占方式备份旧内容；非常规文件不覆盖。备份失败时不得覆盖原 README。
 */
function writeLibraryReadme(base, file, action = 'create') {
  const expected = path.join(base, 'README.md');
  if (path.resolve(file) !== path.resolve(expected)) {
    return { ok: false, reason: `所选库目录已变化，拒绝写入：${file}` };
  }
  if (action === 'update') {
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) {
      return { ok: false, reason: `README 状态不可读：${error.message}` };
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ok: false, reason: '目标已存在且不是普通文件，不覆盖' };
    }
    const original = fs.readFileSync(file);
    let backup;
    try {
      const backups = ensureBackupDirectory(base);
      backup = readmeBackupPath(backups);
      fs.writeFileSync(backup, original, { flag: 'wx' });
      const backupStat = fs.lstatSync(backup);
      if (!backupStat.isFile() || backupStat.isSymbolicLink()
        || Buffer.compare(fs.readFileSync(backup), original) !== 0) {
        throw new Error('README 备份内容校验失败');
      }
    } catch (error) {
      return { ok: false, reason: `README 备份失败：${error.message}` };
    }
    try {
      fs.writeFileSync(file, renderLibraryReadme());
    } catch (error) {
      return { ok: false, reason: `README 更新失败（原备份已保留）：${error.message}` };
    }
    return { ok: true, file, backup };
  }
  if (fs.existsSync(file)) {
    let isFile = false;
    try { isFile = fs.lstatSync(file).isFile(); } catch { isFile = false; }
    if (!isFile) return { ok: false, reason: '目标已存在且不是普通文件，不覆盖' };
    return { ok: true, skipped: true };
  }
  fs.mkdirSync(base, { recursive: true });
  const content = renderLibraryReadme();
  fs.writeFileSync(file, content, { flag: 'wx' });
  return { ok: true, file };
}

/**
 * 恢复核对（执行侧第二道，预检已做名字/路径面）：凭据须为 v2 同一次接入记录，
 * 已有文件的字节摘要必须与凭据预期一致，targets 外不得有路径。
 */
function verifyResumeCredential(base, identity, credential) {
  if (!credential || credential.version !== 2 || credential.stage !== 'awaiting-library' || credential.library_identity !== identity) {
    return { resumable: false, reason: '凭据缺失、版本或阶段不匹配' };
  }
  const expected = credential.expected || {};
  const targets = Array.isArray(credential.targets) ? credential.targets : [];
  // README 更新产生的历史备份由 setup 声明拥有；恢复时允许整个 backups 目录，
  // 保留旧备份，不把它误判为凭据 targets 外的不明内容。
  const declared = new Set([...targets, RESUME_CREDENTIAL_FILE, 'README.md', 'backups']);
  const entries = fs.readdirSync(base);
  const unexpected = entries.filter((name) => !declared.has(name));
  if (unexpected.length > 0) {
    return { resumable: false, reason: `库目录含凭据之外的不明内容：${unexpected.join('、')}` };
  }
  // 已有文件逐字节核对：名字对得上不等于内容对得上。
  for (const name of EXPECTED_LIBRARY_FILES) {
    const file = path.join(base, name);
    if (!fs.existsSync(file)) continue; // 尚未写出，属于待补缺项
    const actual = sha256Of(fs.readFileSync(file));
    if (expected[name] !== actual) {
      return { resumable: false, reason: `${name} 字节摘要与凭据预期不符：期望 ${expected[name] ?? '缺'}，实际 ${actual}` };
    }
  }
  return { resumable: true, reason: null };
}

/** 失败点注入（仅测试）：EFAILAT 模拟中断，保留已成功部分。 */
function guard(failAt, stage) {
  if (failAt === stage) {
    const error = new Error(`模拟中断：${stage}`);
    error.code = 'EFAILAT';
    throw error;
  }
}

/**
 * 执行一次 /psm --setup（原生接入）。
 * options: { projectRoot, lockFiles?, confirmed, approvedPlan?,
 *            failAt?, runCli? }
 * - confirmed 非 true：只读返回预检计划（含根规则内容快照），零写入。
 * - confirmed true 须携带 approvedPlan（用户看到的那份计划）；执行前做批准绑定。
 * - 中断（注入或真实错误）保留已成功部分与凭据。
 * 返回 { ok, applied, pending, errors, stages, plan? }。
 */
export function runSetup({ projectRoot, lockFiles = [], confirmed = false, approvedPlan = null, failAt = null, runCli = defaultRunCli } = {}) {
  const applied = [];
  const errors = [];
  const stages = {};
  if (!confirmed) {
    // 只读预检：宿主据此展示差异，等待用户确认。
    const plan = planSetupWithSnapshot({ projectRoot, lockFiles, runCli });
    return {
      ok: false, applied, pending: [], errors: ['未确认：以下为只读预检差异，零写入'], stages, plan,
    };
  }
  if (!approvedPlan) {
    return {
      ok: false, applied, pending: [], errors: ['已确认但未提供批准计划：先以 confirmed:false 取得预检并展示，确认后原样传回。本次零写入'], stages,
    };
  }
  try {
    // 批准绑定：现场与展示差异逐项核对，失配即拒（分类未变也拒）。
    const binding = checkApprovalBinding(projectRoot, approvedPlan, runCli, lockFiles);
    if (!binding.bound) {
      errors.push('现场与展示计划不符，拒绝执行', ...binding.reasons);
      return { ok: false, applied, pending: [], errors, stages };
    }
    const plan = binding.current;
    const { base } = plan.library;
    let identity = plan.library.identity;
    const checkLibrary = () => assertLibraryIdentity(projectRoot, identity);
    checkLibrary();

    // 现场是中断恢复时先核对凭据；不匹配或含不明内容只报告，不补写或重置。
    if (plan.resume.credential) {
      const resume = verifyResumeCredential(base, identity, plan.resume.credential);
      if (!resume.resumable) {
        errors.push(`接入中断恢复核对未通过：${resume.reason}；只诊断，不补写或重置`);
        return { ok: false, applied, pending: [], errors, stages };
      }
    }
    // 旧名替换（工单10）与旧版提示句迁移（低噪声召回）：blocked 只豁免根规则自身
    // 的等待确认——replace 是用户看过差异并批准的动作。其余阻断来源（坏库
    // diagnose-only、不明半成品、包含性/路径门禁失败、冲突规则）一律照常拦截，
    // 不被 replace 连带放行。
    const rootRuleConfirmationOnly = plan.blocked
      && plan.rootRule.action === 'replace'
      && plan.library.action !== 'diagnose-only'
      && plan.libraryIgnore?.action !== 'refuse'
      && (plan.containment || []).length === 0
      && ['old-name', 'legacy-rule'].includes(plan.rootRule.state);
    if (plan.blocked && !rootRuleConfirmationOnly) {
      errors.push('预检判定阻断（库只诊断、包含性失败或根规则冲突），未执行任何写入');
      return { ok: false, applied, pending: [], errors, stages };
    }

    // 1) 建库（setup 通道：init --no-gitignore；缺库 init，半初始化仅在凭据
    //    核对通过时补缺——预检已把可续建项置为 'resume'）。
    if (plan.library.action === 'init' || plan.library.action === 'resume') {
      if (!fs.existsSync(credentialPath(base))) {
        identity = writeCredential(projectRoot, base, identity, runCli);
        applied.push({ stage: 'credential', kind: 'write-credential', status: 'done' });
      }
      guard(failAt, 'init');
      checkLibrary();
      const initResult = runCli({ args: ['init', '--no-gitignore', '--project-root', projectRoot, '--expect-data-root', identity] });
      if (initResult.status !== 0) {
        errors.push(`init 失败（status=${initResult.status}）：${initResult.stderr || initResult.stdout}`);
        return { ok: false, applied, pending: [], errors, stages };
      }
      stages.init = true;
      const check = runCli({ args: ['library-status', '--project-root', projectRoot, '--expect-data-root', identity] });
      if (check.status !== 0 || JSON.parse(check.stdout).state !== 'valid') {
        errors.push('init 后库验证失败：库未达到有效状态');
        return { ok: false, applied, pending: [], errors, stages };
      }
    }

    // 1b) 库内 .gitignore（5.1.2）：缺失时补写（存量库补写；新库通常已由 init 生成）。
    //     写入复用 init 的确定性逻辑；已有普通文件原样保留，不追加、不覆盖。
    if (plan.libraryIgnore?.action === 'create') {
      guard(failAt, 'library-ignore');
      checkLibrary();
      const ignoreFile = path.join(base, '.gitignore');
      const existing = fs.lstatSync(ignoreFile, { throwIfNoEntry: false });
      if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
        errors.push('库内 .gitignore 已存在但不是普通文件，拒绝写入');
        return { ok: false, applied, pending: [], errors, stages };
      }
      if (!existing) {
        const ignoreInit = runCli({ args: ['init', '--no-gitignore', '--project-root', projectRoot, '--expect-data-root', identity] });
        if (ignoreInit.status !== 0) {
          errors.push(`库内 .gitignore 写入失败（status=${ignoreInit.status}）：${ignoreInit.stderr || ignoreInit.stdout}`);
          return { ok: false, applied, pending: [], errors, stages };
        }
      }
      const created = fs.lstatSync(ignoreFile, { throwIfNoEntry: false });
      if (!created || !created.isFile() || created.isSymbolicLink()) {
        errors.push('库内 .gitignore 写入后校验失败');
        return { ok: false, applied, pending: [], errors, stages };
      }
      applied.push({
        stage: 'library-ignore',
        kind: existing && !stages.init ? 'library-ignore-kept' : 'write-library-ignore',
        status: 'done',
      });
      stages['library-ignore'] = true;
    } else if (plan.libraryIgnore?.action === 'skip') {
      applied.push({ stage: 'library-ignore', kind: 'library-ignore-kept', status: 'done' });
    }

    // 2) 库内 README：确认后创建缺项，或备份并更新已有普通文件为当前模板。
    if (['create', 'update'].includes(plan.readme?.action)) {
      guard(failAt, 'readme');
      checkLibrary();
      const readmeResult = writeLibraryReadme(base, plan.readme.path, plan.readme.action);
      if (!readmeResult.ok) {
        errors.push(`库内说明文件写入失败：${readmeResult.reason}`);
        return { ok: false, applied, pending: [], errors, stages };
      }
      applied.push({
        stage: 'readme',
        kind: plan.readme.action === 'update' ? 'update-readme' : 'write-readme',
        status: 'done',
      });
      stages.readme = true;
    } else if (plan.readme?.action === 'skip') {
      applied.push({ stage: 'readme', kind: 'readme-kept', status: 'done' });
    }

    checkLibrary();
    guard(failAt, 'root-rule');
    const ruleAction = writeRootRule(projectRoot, plan.rootRule.action);
    applied.push({ stage: 'root-rule', kind: `rule-${ruleAction}`, status: 'done' });
    stages['root-rule'] = true;

    // 成功后仅清除本库的临时凭据。
    checkLibrary();
    clearCredential(base);
    return { ok: true, applied, pending: [], errors, stages };
  } catch (error) {
    errors.push(`${error.code || 'ERROR'}: ${error.message}`);
    return { ok: false, applied, pending: [], errors, stages };
  }
}
