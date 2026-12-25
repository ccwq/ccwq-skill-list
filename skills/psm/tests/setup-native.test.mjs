// 工单 13：原生 Wiki 与独立接入——setup 预检不再依赖随包 chief-of-staff 快照。
// 本文件先落「窄红」：接入预检去掉安装范围后，planSetup 必须无快照可用。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planSetup } from '../scripts/setup-preflight.mjs';
import { runSetup, planSetupWithSnapshot } from '../scripts/setup-runner.mjs';

// 测试隔离根：os.tmpdir() 已由运行环境 TEMP/TMP/TMPDIR 指向本工单登记的
// .scratch/13-temp；每个用例结束自清理夹具。
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-native-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

/** 项目树的只读快照：相对路径 → 内容标记（目录含标记）。 */
function snapshotTree(root) {
  const out = {};
  const walk = (base) => {
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(base, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) { out[`${rel}/`] = 'dir'; walk(full); }
      else out[rel] = fs.statSync(full).size.toString();
    }
  };
  walk(root);
  return out;
}

/**
 * Given：缺库、无任何 chief 入口、无根规则的隔离项目（原生 Wiki 版无随包快照）
 * When：运行只读预检 planSetup 且不传 snapshotRoot
 * Then：不抛错；order 不含 install；无 chief 安装计划；library.action=init；
 *       根规则 create；blocked=false；项目树前后完全一致（零写入）
 * 防回归：接入预检继续强制依赖随包 chief 快照（spec §0.1 已移除该依赖）
 */
test('原生接入预检不依赖随包快照，计划无安装步骤', () => {
  const projectRoot = path.join(temp(), 'project');
  fs.mkdirSync(projectRoot, { recursive: true });
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot });

  assert.deepEqual(snapshotTree(projectRoot), before, '预检不得写入任何文件');
  assert.equal(plan.blocked, false, '干净缺库项目的原生接入不应被阻断');
  assert.equal(plan.library.state, 'missing');
  assert.equal(plan.library.action, 'init', '缺库时计划只补 init');
  assert.ok(!plan.order.includes('install'), '原生接入计划不含安装步骤');
  assert.equal(plan.install, null, '不再产出 chief 安装计划');
  assert.equal(plan.rootRule.action, 'create', '根 AGENTS.md 不存在时计划创建');
});

/**
 * Given：缺库隔离项目，用户按预检计划确认接入；接入后库验证为有效
 * When：runSetup confirmed:true 全程执行
 * Then：库目录不出现 wiki/ 子目录——接入不创建 Wiki（spec §3.1「首次确认保存
 *       Wiki 页才创建目录及索引」，预览、接入均不得创建）
 * 防回归：接入顺带初始化固定根 Wiki 目录或索引
 */
test('setup completes without creating wiki directory or index', () => {
  const projectRoot = path.join(temp(), 'no-wiki', 'project');
  fs.mkdirSync(projectRoot, { recursive: true });

  const plan = planSetupWithSnapshot({ projectRoot });
  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });

  assert.equal(outcome.ok, true, outcome.errors.join('；'));
  const base = path.join(projectRoot, '.psm');
  assert.equal(fs.existsSync(path.join(projectRoot, '.project-self-memory')), false, '新项目不得创建旧槽');
  assert.equal(fs.existsSync(path.join(base, 'wiki')), false, '接入不得创建固定根 wiki/ 目录');
  assert.deepEqual(fs.readdirSync(base).sort(), ['.gitignore', 'README.md', 'config.yaml', 'evidence.jsonl', 'memory.md']);
});
