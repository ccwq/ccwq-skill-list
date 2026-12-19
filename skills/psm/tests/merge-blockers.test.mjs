// 工单10 合入阻断补丁（评审反馈三点，窄回归）：
//
// 1) spec §6.5「用户点名才只读复核旧候选」的默认口径：新版查看器 GET /api/snapshot
//    不再读取/呈现旧候选（默认 UI 每次都会请求 snapshot）；点名复核走显式 CLI
//    `cache list` / `cache show`。退役写路由（410）与正式 PATCH 不受影响。
// 2) setup-runner 对 replace 放行 plan.blocked 时不得连带豁免坏库
//    （library.action=diagnose-only）、不明半成品与包含性失败——只豁免旧名根规则
//    自身的等待确认。setup-preflight 的未审候选诊断以可信 valid 库为前提；候选
//    文件非常规（链接/非常规文件）或库不可安全使用时不读候选，只报位置。
// 3) inspectOldNameReferences 最小修正：跳过两个数据槽与根 AGENTS.md（根规则
//    走 replace 差异），保留报告其他项目规则/文档/脚本里的旧名引用。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataBase } from './helpers/data-base.mjs';
import { normaliseEntry } from '../scripts/memory-cache.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../scripts/memory.mjs');
const { planSetup } = await import('../scripts/setup-preflight.mjs');
const { runSetup } = await import('../scripts/setup-runner.mjs');

const runCli = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-blocker-'));
const record = (id, content, status = 'active') => `<!-- <psm id="${id}" type="fact" status="${status}" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n${content}\n`;
const store = (next = '0002') => `<!-- <psm-store version="1" next_id="${next}" group_dimension="" /> -->\n`;
const memory = (root) => path.join(dataBase(root), 'memory.md');

/** 旧槽有效库 + 一条 pending 旧候选。 */
function legacyProjectWithCandidate({ rule } = {}) {
  const root = temp();
  fs.mkdirSync(path.join(root, '.project-self-memory'));
  runCli(root, 'init');
  fs.writeFileSync(memory(root), store('0002') + record('0001', '正式记录'));
  const line = normaliseEntry({
    event_id: 'a00b2c3d4e5f601728394a5b6c7d8e9f',
    type: 'add', target_refid: null, target_record_version: null, base_content: null,
    payload: { content: '旧候选', record_type: 'fact', group: null },
    evidence: {}, source: 'old', created_at: '2026-09-01T00:00:00Z',
    processed_at: null, status: 'pending',
  });
  fs.writeFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), JSON.stringify(line) + '\n');
  if (rule) fs.writeFileSync(path.join(root, 'AGENTS.md'), rule);
  return root;
}

async function startViewer(root) {
  const child = spawn(process.execPath, [cli, '--project-root', root, 'preview'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PSM_VIEWER_OPEN: '' },
  });
  const url = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(Error(`启动超时: ${out}`)), 15000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const match = out.match(/PSM_VIEWER_URL: (\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('exit', (code) => { clearTimeout(timer); reject(Error(`提前退出 code=${code}: ${out}`)); });
  });
  const parsed = new URL(url);
  return {
    child, base: `http://127.0.0.1:${parsed.port}`, token: parsed.hash.replace('#token=', ''),
    stop: () => new Promise((resolve) => { child.on('exit', resolve); child.kill(); }),
  };
}

test('merge blockers', async (t) => {

  await t.test('默认快照不读取旧候选：cache 节恒空，点名复核走显式 CLI', async () => {
    /**
     * Given：旧库含 1 条 pending 旧候选，查看器已启动
     * When：GET /api/snapshot；随后 CLI cache list
     * Then：快照 cache 节恒 {count:0, groups:[]}（零读取旧候选文件）；CLI 只读复核
     *       仍返回 count=1；退役 POST 仍 410；正式 PATCH 仍可用
     * 背景：spec §6.5 默认不读旧候选，用户点名才复核；评审反馈第 1 点
     */
    const root = legacyProjectWithCandidate();
    const viewer = await startViewer(root);
    try {
      const snap = await (await fetch(`${viewer.base}/api/snapshot`, { headers: { Authorization: `Bearer ${viewer.token}` } })).json();
      assert.deepEqual(snap.cache, { count: 0, groups: [] }, '默认快照不呈现旧候选');
      const listed = JSON.parse(runCli(root, 'cache', 'list'));
      assert.equal(listed.count, 1, '点名复核走显式 CLI');
      const r = await fetch(`${viewer.base}/api/cache/prune`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewer.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ store_revision: snap.store_revision }),
      });
      assert.equal(r.status, 410, '退役写路由保持');
    } finally { await viewer.stop(); }
  });

  await t.test('候选文件是符号链接时：预检不读，只报位置不报数量', () => {
    /**
     * Given：候选文件是指向项目外文件的符号链接
     * When：运行只读预检
     * Then：independent=null、count=null、reason 说明候选文件非常规；
     *       链接目标内容不被读入（未跟随链接）
     * 背景：评审反馈第 2 点——不在不可安全库上读候选，拒绝非常规候选文件
     */
    const root = legacyProjectWithCandidate();
    const outside = path.join(path.dirname(root), 'outside-candidates.jsonl');
    fs.writeFileSync(outside, '{"leaked":true}\n');
    const cachePath = path.join(root, '.project-self-memory', 'cache.jsonl');
    fs.rmSync(cachePath);
    fs.symlinkSync(outside, cachePath, 'file');
    const plan = planSetup({ projectRoot: root });
    assert.equal(plan.legacyCandidates.independent, null);
    assert.equal(plan.legacyCandidates.count, null);
    assert.match(plan.legacyCandidates.reason, /非常规|符号链接|不可读取/);
  });

  await t.test('坏库（corrupt）上：replace 放行被阻断，只豁免旧名根规则确认', () => {
    /**
     * Given：记忆库正文损坏（library.action=diagnose-only）+ 根规则为旧名可替换
     * When：带批准计划 confirmed 执行
     * Then：拒绝执行（坏库阻断不被 replace 连带豁免）；根规则与库文件零写入
     * 背景：评审反馈第 2 点——replace 只豁免旧名根规则自身的等待确认
     */
    const root = legacyProjectWithCandidate({
      rule: '# 项目规则\n非简单项目任务开始时，读取相关项目记忆。\n任务结束后，只保存经过验证且可以复用的结论。记录范围包括事实、长期决策和避坑经验。\n',
    });
    // 注入坏正文：首行无可解析的 psm-store 结构 → 库 corrupt（diagnose-only）。
    fs.writeFileSync(memory(root), '这不是 psm 库正文，首行无结构标记\n');
    const plan = runSetup({ projectRoot: root }).plan;
    assert.equal(plan.rootRule.action, 'replace');
    assert.equal(plan.library.action, 'diagnose-only');
    const result = runSetup({ projectRoot: root, confirmed: true, approvedPlan: plan });
    assert.equal(result.ok, false, '坏库不得被 replace 连带放行');
    assert.match(fs.readFileSync(memory(root), 'utf8'), /首行无结构标记/, '库文件零写入');
    assert.ok(!fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8').includes('使用 `psm` 读取'), '根规则零写入');
  });

  await t.test('旧名扫描跳过两个数据槽与根 AGENTS.md，保留报告其他规则', () => {
    /**
     * Given：项目含 .psm/（另一槽）、根 AGENTS.md（旧名句）、docs/rule.md（旧名引用）、
     *       scripts/deploy.sh（旧名引用）
     * When：运行只读预检
     * Then：oldNameReferences 不含两个数据槽内文件与根 AGENTS.md；仍报告
     *       docs/rule.md 与 scripts/deploy.sh
     * 背景：评审反馈第 3 点——最小修正跳过范围，保留其他项目规则的报告
     */
    const root = legacyProjectWithCandidate({
      rule: '# 项目规则\n非简单项目任务开始时，读取相关项目记忆。\n任务结束后，只保存经过验证且可以复用的结论。记录范围包括事实、长期决策和避坑经验。\n',
    });
    fs.mkdirSync(path.join(root, '.psm'));
    fs.writeFileSync(path.join(root, '.psm', 'notes.md'), 'project-self-memory 在另一槽\n');
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'rule.md'), '参见 skills/project-self-memory/。\n');
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts', 'deploy.sh'), 'echo project-self-memory\n');
    const plan = planSetup({ projectRoot: root });
    const reported = plan.oldNameReferences.map((r) => r.path);
    assert.ok(!reported.some((p) => p.includes('.psm' + path.sep)), '另一数据槽被跳过');
    assert.ok(!reported.some((p) => p.endsWith('AGENTS.md')), '根规则本体被跳过');
    assert.ok(!reported.some((p) => p.includes('.project-self-memory')), '所选库被跳过');
    assert.ok(reported.some((p) => p.endsWith('rule.md')), '其他项目规则仍报告');
    assert.ok(reported.some((p) => p.endsWith('deploy.sh')), '脚本仍报告');
  });
});
