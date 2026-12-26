import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planSetup, RULE_BLOCK } from '../scripts/setup-preflight.mjs';
import { runSetup } from '../scripts/setup-runner.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const setupCli = path.resolve(here, '../scripts/setup.mjs');
const tempRoots = new Set();

function freshProject(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `psm-setup-cli-${name}-`));
  tempRoots.add(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

function runCli(projectRoot, ...args) {
  const result = spawnSync(process.execPath, [setupCli, ...args, '--project-root', projectRoot], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function tree(root) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { out[key] = '<dir>'; walk(full, key); }
      else out[key] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(root, '');
  return out;
}

/**
 * Given：一个全新空项目，尚无 .psm/ 与 AGENTS.md
 * When：运行 setup.mjs plan（只读）
 * Then：退出码 0，输出 planId 与 init/library-ignore/readme/root-rule 待写入动作，且项目目录零写入
 * 背景：setup 预检必须零写入，并给后续 apply 提供可绑定的 planId
 */
test('setup.mjs plan 输出 planId 且零写入', () => {
  const root = freshProject('plan');
  const before = tree(root);
  const result = runCli(root, 'plan', '--json');
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.match(payload.planId, /^[0-9a-f]{12}$/);
  assert.deepEqual(payload.writes, ['library:init', 'library-ignore:create', 'readme:create', 'root-rule:create']);
  assert.deepEqual(tree(root), before, 'plan 不得写入任何文件');
});

/**
 * Given：全新项目已完成 plan，但用户尚未批准（未传或传错 planId）
 * When：运行 setup.mjs apply（缺 planId / 错误 planId）
 * Then：拒绝执行且项目零写入
 * 背景：apply 必须绑定用户看到的 planId，缺授权或失配不得落盘
 */
test('setup.mjs apply 缺少或错误 planId 时拒绝执行', () => {
  const root = freshProject('apply-refuse');
  const missing = runCli(root, 'apply');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /plan-id/);
  const wrong = runCli(root, 'apply', '--plan-id', 'deadbeef0000');
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /计划已变化/);
  assert.deepEqual(fs.readdirSync(root), [], '拒绝时不得写入');
});

/**
 * Given：全新项目已完成 plan 并取得 planId
 * When：用原样 planId 运行 setup.mjs apply
 * Then：退出码 0，建库有效并写入 README 与标准 <psm> 块；再次 plan 报告已接入无需写入
 * 背景：正常接入路径应只需 plan → apply 两次调用完成
 */
test('setup.mjs apply 后项目完成接入，plan 报告无需写入', () => {
  const root = freshProject('apply-ok');
  const planned = runCli(root, 'plan', '--json');
  const planId = JSON.parse(planned.stdout).planId;

  const applied = runCli(root, 'apply', '--plan-id', planId, '--json');
  assert.equal(applied.status, 0, applied.stderr);
  const result = JSON.parse(applied.stdout);
  assert.equal(result.ok, true);
  assert.ok(fs.existsSync(path.join(root, '.psm', 'memory.md')));
  assert.ok(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8').includes(RULE_BLOCK));

  const replanned = runCli(root, 'plan', '--json');
  const payload = JSON.parse(replanned.stdout);
  assert.deepEqual(payload.writes, ['readme:update']);
  const human = runCli(root, 'plan');
  assert.match(human.stdout, /readme: update/);
});

/**
 * Given：项目已完成首次 setup，库内 README 被用户改写为普通自定义文件。
 * When：运行 plan/apply，再对当前模板重复 plan/apply。
 * Then：plan 将 README update 纳入 writes；apply 成功覆盖并保留备份；重复执行不因备份目录而阻断。
 */
test('setup CLI 将 README update 纳入 plan/apply 且可重复执行', () => {
  const root = freshProject('readme-update');
  const firstPlan = JSON.parse(runCli(root, 'plan', '--json').stdout);
  assert.equal(runCli(root, 'apply', '--plan-id', firstPlan.planId).status, 0);

  const readme = path.join(root, '.psm', 'README.md');
  const original = '# CLI 自定义 README\n';
  fs.writeFileSync(readme, original);
  const planned = runCli(root, 'plan', '--json');
  assert.equal(planned.status, 0, planned.stderr);
  const payload = JSON.parse(planned.stdout);
  assert.deepEqual(payload.writes, ['readme:update']);

  const applied = runCli(root, 'apply', '--plan-id', payload.planId, '--json');
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(fs.readFileSync(readme, 'utf8'), /# PSM 记忆库说明/);
  const backups = fs.readdirSync(path.join(root, '.psm', 'backups')).filter((name) => name.startsWith('README.md.bak-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(root, '.psm', 'backups', backups[0]), 'utf8'), original);

  const repeated = JSON.parse(runCli(root, 'plan', '--json').stdout);
  assert.deepEqual(repeated.writes, ['readme:update']);
  const reapplied = runCli(root, 'apply', '--plan-id', repeated.planId, '--json');
  assert.equal(reapplied.status, 0, reapplied.stderr);
  assert.equal(fs.readdirSync(path.join(root, '.psm', 'backups')).filter((name) => name.startsWith('README.md.bak-')).length, 2);
});
/**
 * Given：项目已有无关 AGENTS.md，plan 后现场 AGENTS.md 被修改（批准后漂移）
 * When：拿着旧 planId 运行 setup.mjs apply
 * Then：因 planId 不一致被拒绝，零写入
 * 背景：批准绑定的是展示时的现场快照，现场变化后不得沿用旧授权
 */
test('setup.mjs apply 在计划漂移后拒绝执行', () => {
  const root = freshProject('drift');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# 项目规则\n');
  const planned = runCli(root, 'plan', '--json');
  const planId = JSON.parse(planned.stdout).planId;
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# 项目规则\n新增一行\n');
  const before = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');

  const result = runCli(root, 'apply', '--plan-id', planId);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /计划已变化/);
  assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), before, '漂移拒绝时零写入');
});

/**
 * Given：runSetup 收到未带 contentAtPlan 的批准计划（直接由 planSetup 产生）
 * When：运行 runSetup confirmed:true
 * Then：拒绝执行并提示缺根规则内容快照，零写入
 * 背景：防止绕过批准绑定校验（上次验证会话暴露的漏洞）
 */
test('runSetup 拒绝缺少 contentAtPlan 的批准计划', () => {
  const root = freshProject('snapshot');
  const plan = planSetup({ projectRoot: root });
  const result = runSetup({ projectRoot: root, confirmed: true, approvedPlan: plan });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((line) => line.includes('contentAtPlan')), result.errors.join('；'));
  assert.deepEqual(fs.readdirSync(root), [], '拒绝时不得写入');
});

/**
/**
 * Given：项目已完成接入，但 .psm/.gitignore 被删除（模拟 5.1.2 之前的存量库）
 * When：运行 setup.mjs plan，再用返回的 planId 执行 apply
 * Then：plan 报仅剩 library-ignore:create；apply 后补写 .psm/.gitignore（含 backups/ 与锁规则），
 *       再 plan 报告无需写入
 * 背景：存量已接入库需通过 setup 补写库内忽略文件，不触碰项目根 .gitignore
 */
test('setup.mjs 为存量有效库补写 .psm/.gitignore', () => {
  const root = freshProject('backfill');
  const first = runCli(root, 'plan', '--json');
  const firstId = JSON.parse(first.stdout).planId;
  assert.equal(runCli(root, 'apply', '--plan-id', firstId).status, 0);

  const ignoreFile = path.join(root, '.psm', '.gitignore');
  fs.rmSync(ignoreFile);
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), false, '项目根 .gitignore 仍未被创建');

  const planned = runCli(root, 'plan', '--json');
  assert.equal(planned.status, 0, planned.stderr);
  const payload = JSON.parse(planned.stdout);
  assert.deepEqual(payload.writes, ['library-ignore:create', 'readme:update']);
  assert.equal(payload.plan.libraryIgnore.action, 'create');

  const applied = runCli(root, 'apply', '--plan-id', payload.planId, '--json');
  assert.equal(applied.status, 0, applied.stderr);
  const content = fs.readFileSync(ignoreFile, 'utf8');
  assert.match(content, /^backups\/$/m);
  assert.match(content, /^memory\.lock$/m);
  assert.match(content, /^cache\.jsonl$/m);
  assert.equal(fs.existsSync(path.join(root, '.gitignore')), false, '补写仍不得触碰项目根 .gitignore');

  const replanned = JSON.parse(runCli(root, 'plan', '--json').stdout);
  assert.deepEqual(replanned.writes, ['readme:update']);
});

/**
 * Given：setup.mjs --help
 * When：运行 CLI
 * Then：退出码 0 并输出 usage，包含 plan/apply 用法
 * 背景：修复旧 setup-preflight.mjs --help 静默退出、Agent 无法发现入口的问题
 */
test('setup.mjs --help 输出用法', () => {
  const result = spawnSync(process.execPath, [setupCli, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /plan/);
  assert.match(result.stdout, /apply/);
});
