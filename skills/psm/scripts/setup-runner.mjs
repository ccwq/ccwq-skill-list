// /psm --setup 的确认后执行与中断恢复模块（spec §3，工单 05）。
//
// 职责边界：
// - 只在 confirmed: true 时执行；拒绝（confirmed 非 true）零写入。
// - 按 spec §3 顺序执行：安装并验收双入口 → CLI init 建库并验证 → 写根规则。
//   安装失败不新建库、不写根规则；库为只诊断状态时整体停止。
// - 建库期间落持久化临时接入凭据（.project-self-memory/setup-resume.json）：
//   只记目标位置、拟创建文件及预期摘要，不存任务内容或授权；成功后清除。
// - 恢复：凭据能证明同一次接入中断（stage、targets 与预期摘要一致）且现场
//   无不明内容时只补缺；不匹配或含不明内容只报告，不补写或重置。
// - 写入面：双入口槽位（chief-installer 的独占写）、必要库文件（经 CLI init）、
//   临时凭据、根 AGENTS.md 的提示句。不写全局、不部署运行时、不初始化 Wiki、
//   不增删 .gitignore 旧暂存忽略项（init 的 cache 屏蔽块属 init 既有语义）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { applyPlan, verifyInstall } from './chief-installer.mjs';
import {
  planSetup,
  RESUME_CREDENTIAL_FILE,
  RULE_SENTENCE,
} from './setup-preflight.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ENTRY = path.join(here, 'memory.mjs');

/** 库目录路径与凭据路径。 */
function libraryBase(projectRoot) {
  return path.join(projectRoot, '.project-self-memory');
}

function credentialPath(projectRoot) {
  return path.join(libraryBase(projectRoot), RESUME_CREDENTIAL_FILE);
}

/** 默认 runner：参数数组直调源码入口，无 shell 拼接。 */
function defaultRunCli({ args }) {
  const stdout = execFileSync(process.execPath, [SOURCE_ENTRY, ...args], { encoding: 'utf8' });
  return { stdout, stderr: '', status: 0 };
}

/** 预期落盘的核心库文件（与 CLI init 产物一致；与预检的凭据 targets 对齐）。 */
const EXPECTED_LIBRARY_FILES = ['config.yaml', 'memory.md', 'evidence.jsonl'];

/**
 * 恢复核对：以预检的只读结论为准（同一次接入中断 + 无不明内容）。
 * runner 侧不再重复扫描；核对未通过时预检已把 library.action 压为 diagnose-only。
 */
function checkResume(plan) {
  const check = plan.resume.check;
  if (!check || !check.resumable) {
    const reason = check?.reason || '无接入中断凭据';
    return { resumable: false, reason };
  }
  return check;
}

/** 写临时接入凭据（拟创建目标 + 预期标记，不含任务内容或授权）。 */
function writeCredential(projectRoot) {
  const base = libraryBase(projectRoot);
  fs.mkdirSync(base, { recursive: true });
  const file = credentialPath(projectRoot);
  // 独占写：凭据已存在时不覆盖（保持原中断记录，由恢复核对裁决）。
  if (fs.existsSync(file)) return;
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    stage: 'awaiting-library',
    targets: [...EXPECTED_LIBRARY_FILES, 'root-rule'],
    expected: { library_files: EXPECTED_LIBRARY_FILES, rule_sentence_sha_prefix: RULE_SENTENCE.slice(0, 12) },
  }, null, 2));
}

function clearCredential(projectRoot) {
  const file = credentialPath(projectRoot);
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

/** 根规则写入：create / append 都走这里；写入前复核差异仍成立。 */
function writeRootRule(projectRoot, expectAction) {
  const file = path.join(projectRoot, 'AGENTS.md');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const hasSentence = current.split(/\r?\n/).some((line) => line.trim() === RULE_SENTENCE);
  if (hasSentence) return 'skip';
  if (expectAction === 'create' && current.trim() !== '') {
    throw new Error('根规则现场与计划不符：计划为新建但文件已出现，拒绝写入');
  }
  if (expectAction === 'append' && current.trim() === '') {
    throw new Error('根规则现场与计划不符：计划为追加但文件已消失，拒绝写入');
  }
  const next = current.trim()
    ? `${current.replace(/\s*$/, '\n')}${RULE_SENTENCE}\n`
    : `${RULE_SENTENCE}\n`;
  fs.writeFileSync(file, next);
  return expectAction;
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
 * 执行一次 /psm --setup。
 * options: { projectRoot, snapshotRoot, lockFiles?, confirmed, failAt?, runCli? }
 * confirmed 非 true 时不执行任何动作；中断（注入或真实错误）保留已成功部分与凭据。
 * 返回 { ok, applied, errors, stages }。
 */
export function runSetup({ projectRoot, snapshotRoot, lockFiles = [], confirmed = false, failAt = null, runCli = defaultRunCli } = {}) {
  const applied = [];
  const errors = [];
  const stages = {};
  if (!confirmed) {
    return { ok: false, applied, pending: [], errors: ['未确认接入：本次零写入，预检差异请通过 planSetup 查看'], stages };
  }
  try {
    const plan = planSetup({ projectRoot, snapshotRoot, lockFiles, runCli });
    // 现场是中断恢复时先核对凭据；不匹配或含不明内容只报告，不补写或重置。
    if (plan.resume.credential) {
      const resume = checkResume(plan);
      if (!resume.resumable) {
        errors.push(`接入中断恢复核对未通过：${resume.reason}；只诊断，不补写或重置`);
        return { ok: false, applied, pending: [], errors, stages };
      }
    }
    if (plan.blocked) {
      errors.push('预检判定阻断（快照校验失败、库只诊断或根规则冲突），未执行任何写入');
      return { ok: false, applied, pending: plan.install.conflicts.map((c) => c.id), errors, stages };
    }

    // 1) 双入口安装（chief-installer 自带预检零写入与独占写）。
    guard(failAt, 'install');
    const installResult = applyPlan(plan.install, { decisions: {} });
    if (!installResult.ok) {
      errors.push(...installResult.errors);
      return { ok: false, applied: installResult.applied, pending: installResult.pending, errors, stages };
    }
    for (const action of installResult.applied) applied.push({ stage: 'install', ...action });
    stages.install = true;
    const verify = verifyInstall({ projectRoot, manifest: plan.install.manifest });
    if (!verify.ok) {
      errors.push(...verify.errors.map((e) => `双入口验收失败：${e}`));
      return { ok: false, applied, pending: [], errors, stages };
    }
    stages['install-verified'] = true;

    // 2) 建库（缺库 init；半初始化仅在凭据核对通过时补缺——预检已把
    //    可续建半初始化的 library.action 置为 'resume'）。
    if (plan.library.action === 'init' || plan.library.action === 'resume') {
      if (!fs.existsSync(credentialPath(projectRoot))) {
        writeCredential(projectRoot);
        applied.push({ stage: 'credential', kind: 'write-credential', status: 'done' });
      }
      guard(failAt, 'init');
      const initResult = runCli({ args: ['init', '--project-root', projectRoot] });
      if (initResult.status !== 0) {
        errors.push(`init 失败（status=${initResult.status}）：${initResult.stderr || initResult.stdout}`);
        return { ok: false, applied, pending: [], errors, stages };
      }
      stages.init = true;
      const check = runCli({ args: ['library-status', '--project-root', projectRoot] });
      if (JSON.parse(check.stdout).state !== 'valid') {
        errors.push('init 后库验证失败：库未达到有效状态');
        return { ok: false, applied, pending: [], errors, stages };
      }
    }

    // 3) 写根规则（写前复核差异仍成立；失败保留完整库）。
    guard(failAt, 'root-rule');
    const ruleAction = writeRootRule(projectRoot, plan.rootRule.action);
    applied.push({ stage: 'root-rule', kind: `rule-${ruleAction}`, status: 'done' });
    stages['root-rule'] = true;

    // 4) 成功清除临时凭据；重跑不重复。
    clearCredential(projectRoot);
    return { ok: true, applied, pending: [], errors, stages };
  } catch (error) {
    errors.push(`${error.code || 'ERROR'}: ${error.message}`);
    return { ok: false, applied, pending: [], errors, stages };
  }
}
