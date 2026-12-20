// 工单10 切片4：根规则旧名差异预览与确认替换（spec §6.2，工单04 卡 2）。
//
// 契约：/psm --setup 只对根 AGENTS.md 展示旧名（project-self-memory 时代）规则
// 替换差异，确认才改；其他位置（项目内脚本、其他文档、全局配置）发现旧名引用
// 时只在计划里报告位置，不代改。旧名替换差异未确认前整体 blocked（零写入）。
//
// 旧句（基线 4325aa4 根 README 同文，用户项目副本照抄两行）：
//   非简单项目任务开始时，读取相关项目记忆。
//   任务结束后，只保存经过验证且可以复用的结论。记录范围包括事实、长期决策和避坑经验。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../scripts/memory.mjs');
const { planSetup, RULE_SENTENCE } = await import('../scripts/setup-preflight.mjs');
const { runSetup } = await import('../scripts/setup-runner.mjs');

const runCli = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-oldname-'));

const OLD_RULE_LINES = '非简单项目任务开始时，读取相关项目记忆。\n任务结束后，只保存经过验证且可以复用的结论。记录范围包括事实、长期决策和避坑经验。';

/** 旧槽有效库 + 根 AGENTS.md 含旧名规则。 */
function legacyProjectWithOldRule(extraFiles = {}) {
  const root = temp();
  fs.mkdirSync(path.join(root, '.project-self-memory'));
  runCli(root, 'init');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), `# 项目规则\n${OLD_RULE_LINES}\n`);
  for (const [name, content] of Object.entries(extraFiles)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

test('setup previews old-name root rule replacement', async (t) => {

  await t.test('旧名规则识别为 replace-preview：整体 blocked，确认前零写入', () => {
    /**
     * Given：旧槽有效库，根 AGENTS.md 只含旧名时代的两行规则（提到「项目记忆」）
     * When：运行只读预检
     * Then：rootRule.state='old-name'、action='replace'，附差异预览（old/new 文本）；
     *       blocked=true；AGENTS.md 字节不变
     * 背景：spec §6.2「展示旧名替换差异，确认才改」；未确认前不得写入
     */
    const root = legacyProjectWithOldRule();
    const before = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    const plan = planSetup({ projectRoot: root });
    assert.equal(plan.rootRule.state, 'old-name');
    assert.equal(plan.rootRule.action, 'replace');
    assert.ok(plan.rootRule.diffPreview, '带差异预览');
    assert.match(plan.rootRule.diffPreview.old, /非简单项目任务开始时，读取相关项目记忆/);
    assert.equal(plan.rootRule.diffPreview.new, RULE_SENTENCE);
    assert.equal(plan.blocked, true, '旧名替换未确认前阻断接入写入');
    assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), before);
  });

  await t.test('旧名替换被确认后：仅根规则换句，其他文件不动', () => {
    /**
     * Given：同一项目，用户已看过预览并批准（approvedPlan 原样传回）
     * When：runSetup confirmed=true
     * Then：ok=true；AGENTS.md 变为含标准提示句（且不再含旧句），除 AGENTS.md 与
     *       凭据区外其他文件字节不变
     * 背景：确认才改；替换只碰根规则一处
     */
    const root = legacyProjectWithOldRule({
      'scripts/deploy.sh': '#!/bin/sh\necho project-self-memory\n',
      'docs/notes.md': '见 skills/project-self-memory/。\n',
    });
    const plan = runSetup({ projectRoot: root }).plan;
    const filesBefore = Object.fromEntries(
      ['scripts/deploy.sh', 'docs/notes.md'].map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]),
    );
    const result = runSetup({ projectRoot: root, confirmed: true, approvedPlan: plan });
    assert.equal(result.ok, true, `执行应成功：${result.errors.join('；')}`);
    const rule = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    assert.match(rule, /开始非简单任务时，使用 `psm` 读取相关项目经验/);
    assert.ok(!rule.includes('非简单项目任务开始时，读取相关项目记忆'), '旧句被替换掉');
    for (const [f, content] of Object.entries(filesBefore)) {
      assert.equal(fs.readFileSync(path.join(root, f), 'utf8'), content, `${f} 不代改`);
    }
  });

  await t.test('其他位置的旧名引用只报告不代改：计划带 oldNameReferences', () => {
    /**
     * Given：项目里 scripts/deploy.sh 与 docs/notes.md 引用旧名
     * When：运行只读预检
     * Then：plan.oldNameReferences 列出两个文件位置；rootRule 之外不产生任何
     *       写入计划；预检后文件字节不变
     * 背景：spec §6.2「其他位置仅报告」；不代改脚本/文档/全局设置
     */
    const root = legacyProjectWithOldRule({
      'scripts/deploy.sh': '#!/bin/sh\necho project-self-memory\n',
      'docs/notes.md': '见 skills/project-self-memory/。\n',
    });
    const before = Object.fromEntries(
      ['scripts/deploy.sh', 'docs/notes.md', 'AGENTS.md'].map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]),
    );
    const plan = planSetup({ projectRoot: root });
    assert.ok(Array.isArray(plan.oldNameReferences));
    const reported = plan.oldNameReferences.map((r) => r.path);
    assert.ok(reported.some((p) => p.endsWith('deploy.sh')), '脚本旧名被报告');
    assert.ok(reported.some((p) => p.endsWith('notes.md')), '文档旧名被报告');
    assert.ok(!reported.some((p) => p.endsWith('AGENTS.md')), '根规则走 replace 差异，不在其他位置报告里');
    for (const [f, content] of Object.entries(before)) {
      assert.equal(fs.readFileSync(path.join(root, f), 'utf8'), content, `${f} 预检零触碰`);
    }
  });

  await t.test('现场变化时替换授权不转移：内容漂移拒绝执行', () => {
    /**
     * Given：预检后、确认前，用户改了 AGENTS.md
     * When：带旧 approvedPlan 确认执行
     * Then：拒绝执行（批准绑定失配），零写入
     * 背景：授权绑定展示内容，现场变化须重新预览
     */
    const root = legacyProjectWithOldRule();
    const plan = runSetup({ projectRoot: root }).plan;
    fs.appendFileSync(path.join(root, 'AGENTS.md'), '\n新增一行。\n');
    const before = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    const result = runSetup({ projectRoot: root, confirmed: true, approvedPlan: plan });
    assert.equal(result.ok, false, '内容漂移必须拒绝');
    assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), before, '拒绝后零写入');
  });
});
