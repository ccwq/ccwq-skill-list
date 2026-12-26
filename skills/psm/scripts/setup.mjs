#!/usr/bin/env node
/**
 * /psm --setup 的统一 CLI 入口（plan / apply）。
 *
 * 目标：Agent 不再拼 setup-preflight/setup-runner 模块调用或写临时脚本。
 * - plan  ：只读预检，输出摘要、动作列表与 planId；零写入。
 * - apply ：带 planId 复核现场（与用户看到的计划绑定），一致才执行写入。
 * 全部动作 reuse/skip 时 plan 直接报告已接入，无需调用 apply。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { planSetupWithSnapshot, runSetup } from './setup-runner.mjs';

const USAGE = `用法:
  node setup.mjs plan  [--project-root <dir>] [--json]
  node setup.mjs apply [--project-root <dir>] --plan-id <id> [--json]
  node setup.mjs --help

说明:
  plan   只读预检，输出 planId 与待写入动作；零写入。全部 reuse/skip 时直接报告已接入。
  apply  用户批准后执行；现场预检与 planId 不一致即拒绝，不沿用旧授权。
`;

function parseArgs(argv) {
  const result = { command: null, projectRoot: process.cwd(), planId: null, json: false, help: false };
  let i = 0;
  if (argv[i] && !argv[i].startsWith('-')) {
    result.command = argv[i];
    i += 1;
  }
  for (; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg === '--json') result.json = true;
    else if (arg === '--project-root') {
      const value = argv[i + 1];
      if (!value) throw new Error('--project-root 需要路径参数');
      result.projectRoot = path.resolve(value);
      i += 1;
    } else if (arg === '--plan-id') {
      const value = argv[i + 1];
      if (!value) throw new Error('--plan-id 需要计划 ID');
      result.planId = value;
      i += 1;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return result;
}

/** 稳定 JSON（键排序）供 planId 哈希，避免对象键顺序造成同一现场 ID 漂移。 */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 计划 ID：当前只读预检快照（含根规则 contentAtPlan）的短哈希。 */
export function computePlanId(plan) {
  return crypto.createHash('sha256').update(stableStringify(plan)).digest('hex').slice(0, 12);
}

/** 待写入动作列表；为空表示已接入、无需写入。 */
export function planWrites(plan) {
  const writes = [];
  if (plan.library?.action === 'init' || plan.library?.action === 'resume') {
    writes.push(`library:${plan.library.action}`);
  }
  if (plan.libraryIgnore?.action === 'create') writes.push('library-ignore:create');
  if (['create', 'update'].includes(plan.readme?.action)) writes.push(`readme:${plan.readme.action}`);
  if (['create', 'append', 'replace'].includes(plan.rootRule?.action)) {
    writes.push(`root-rule:${plan.rootRule.action}`);
  }
  return writes;
}

/** 与 setup-runner 的豁免规则一致：replace 类 legacy 根规则可在确认后执行。 */
export function planCanApply(plan) {
  if (!plan.blocked) return true;
  return plan.rootRule?.action === 'replace'
    && plan.library?.action !== 'diagnose-only'
    && plan.libraryIgnore?.action !== 'refuse'
    && (plan.containment || []).length === 0
    && ['old-name', 'legacy-rule'].includes(plan.rootRule?.state);
}

function planSummary(plan, planId) {
  const writes = planWrites(plan);
  const lines = [
    `projectRoot: ${plan.projectRoot}`,
    `planId: ${planId}`,
    `library: ${plan.library?.state} -> ${plan.library?.action}`,
    `libraryIgnore: ${plan.libraryIgnore?.action ?? 'n/a'}`,
    `rootRule: ${plan.rootRule?.state} -> ${plan.rootRule?.action}`,
    `readme: ${plan.readme?.action ?? 'n/a'}`,
    `blocked: ${plan.blocked}`,
    `writes: ${writes.length ? writes.join(', ') : '(none)'}`,
  ];
  if (plan.rootRule?.diffPreview) {
    lines.push('rootRule diff (old):', plan.rootRule.diffPreview.old, 'rootRule diff (new):', plan.rootRule.diffPreview.new);
  }
  if (plan.blocked) {
    const reasons = [
      ...(plan.library?.reasons || []),
      ...(plan.containment || []),
      ...(plan.libraryIgnore?.reason ? [plan.libraryIgnore.reason] : []),
      ...(plan.rootRule?.diffHint ? [plan.rootRule.diffHint] : []),
    ];
    if (reasons.length) lines.push(`blockedReasons: ${reasons.join('；')}`);
  }
  lines.push(writes.length === 0 && !plan.blocked ? '结论: 已接入，无需写入。' : '结论: 存在待写入动作；展示计划并取得用户批准后执行 apply。');
  return lines.join('\n');
}

function printResult(result) {
  console.log(`ok: ${result.ok}`);
  console.log(`applied: ${JSON.stringify(result.applied || [])}`);
  console.log(`pending: ${JSON.stringify(result.pending || [])}`);
  console.log(`errors: ${JSON.stringify(result.errors || [])}`);
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`SETUP_ERROR: ${error.message}\n${USAGE}`);
    return 1;
  }
  if (args.help || args.command === 'help' || args.command === null) {
    console.log(USAGE);
    return args.help || args.command === 'help' ? 0 : 1;
  }

  if (args.command === 'plan') {
    const plan = planSetupWithSnapshot({ projectRoot: args.projectRoot });
    const planId = computePlanId(plan);
    if (args.json) {
      console.log(JSON.stringify({ planId, writes: planWrites(plan), canApply: planCanApply(plan), plan }, null, 2));
    } else {
      console.log(planSummary(plan, planId));
    }
    if (!planCanApply(plan)) {
      console.error('SETUP_BLOCKED: 预检判定阻断，不能执行 apply；请按上方原因处理。');
      return 2;
    }
    return 0;
  }

  if (args.command === 'apply') {
    if (!args.planId) {
      console.error(`SETUP_ERROR: apply 需要 --plan-id（先运行 plan 并把生成的 planId 原样传回）\n${USAGE}`);
      return 1;
    }
    const plan = planSetupWithSnapshot({ projectRoot: args.projectRoot });
    const currentId = computePlanId(plan);
    if (currentId !== args.planId) {
      const payload = { ok: false, error: 'plan-changed', expectedPlanId: args.planId, currentPlanId: currentId };
      console.error(args.json ? JSON.stringify(payload, null, 2) : `SETUP_ERROR: 计划已变化（批准 ${args.planId}，现场 ${currentId}）；请重新执行 plan 并重新确认，未写入任何文件。`);
      return 1;
    }
    if (!planCanApply(plan)) {
      console.error(args.json
        ? JSON.stringify({ ok: false, error: 'blocked', planId: currentId, plan }, null, 2)
        : `SETUP_ERROR: 预检判定阻断，未执行任何写入。\n${planSummary(plan, currentId)}`);
      return 2;
    }
    const writes = planWrites(plan);
    if (writes.length === 0) {
      const payload = { ok: true, noop: true, planId: currentId, applied: [], pending: [], errors: [] };
      console.log(args.json ? JSON.stringify(payload, null, 2) : `ok: true\n无需写入：项目已接入（planId: ${currentId}）。`);
      return 0;
    }
    const result = runSetup({ projectRoot: args.projectRoot, confirmed: true, approvedPlan: plan });
    if (args.json) console.log(JSON.stringify({ planId: currentId, ...result }, null, 2));
    else printResult(result);
    return result.ok ? 0 : 1;
  }

  console.error(`SETUP_ERROR: 未知子命令 ${args.command}\n${USAGE}`);
  return 1;
}

const invokedAsEntry = process.argv[1]
  && fs.realpathSync.native(path.resolve(process.argv[1])) === fs.realpathSync.native(fileURLToPath(import.meta.url));

if (invokedAsEntry) {
  process.exitCode = main(process.argv.slice(2));
}
