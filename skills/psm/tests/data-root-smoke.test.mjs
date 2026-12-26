import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { MemorySession } from '../scripts/memory-session.mjs';
import { planSetupWithSnapshot, runSetup } from '../scripts/setup-runner.mjs';
import { renderLibraryReadme } from '../scripts/readme-template.mjs';
import { defaultWikiIo } from '../scripts/wiki-io.mjs';
import { planWikiPreview, createWikiConfirmHandle, applyConfirmedWikiWrites } from '../scripts/wiki-confirm.mjs';

// 工单 14 冒烟：隔离新项目 .psm 的完整链路——
// 预检零写入 → 确认接入写 README 但不建 Wiki → 首个确认 Wiki 页与索引。
// 同时保留旧槽沿用与选址漂移拒写的显式断言。

const here = path.dirname(fileURLToPath(import.meta.url));
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-14-smoke-'));
const newSlot = (root) => path.join(root, '.psm');
const legacySlot = (root) => path.join(root, '.project-self-memory');
const wikiDir = (root) => path.join(newSlot(root), 'wiki');

/** 递归快照目录内容，用于证明「零写入」。 */
function snapshotTree(dir) {
  const out = {};
  const walk = (current, prefix) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { out[key] = '<dir>'; walk(full, key); }
      else out[key] = fs.readFileSync(full);
    }
  };
  walk(dir, '');
  return out;
}

test('新项目冒烟：预检零写入，确认接入写库与 README 但不建 Wiki', () => {
  // Given 一个全新项目根（无任何库目录）
  const root = temp();
  try {
    // When 预检（未确认）
    const preview = planSetupWithSnapshot({ projectRoot: root });

    // Then 预检零写入：项目根与两个槽位都不产生任何文件
    assert.deepEqual(fs.readdirSync(root), [], '预检不得在项目根创建任何东西');
    assert.equal(fs.existsSync(newSlot(root)), false, '预检不得创建 .psm/');
    assert.equal(fs.existsSync(legacySlot(root)), false, '预检不得创建旧槽');
    // 预览计划指向新库槽位（选定目录贯穿接入）
    assert.equal(preview.library.base, newSlot(root), '预检须指向新库槽位');
    // 预览展示是否补说明文件（README）
    assert.ok(preview.readme, '预览须展示 README 补缺计划');
    assert.equal(preview.readme.action, 'create', '新库无 README 时计划创建');

    // When 确认执行（带原样批准计划）
    const result = runSetup({ projectRoot: root, confirmed: true, approvedPlan: preview.plan ?? preview });

    // Then 库建在 .psm/，README 已写入，Wiki 未创建，.gitignore 未被改写
    assert.ok(result.ok, `接入应成功：${result.errors.join('；')}`);
    assert.ok(fs.existsSync(path.join(newSlot(root), 'memory.md')), '库须建在 .psm/');
    assert.ok(fs.existsSync(path.join(newSlot(root), 'config.yaml')), 'config 须在 .psm/');
    assert.ok(fs.existsSync(path.join(newSlot(root), 'evidence.jsonl')), '账本须在 .psm/');
    assert.equal(fs.existsSync(legacySlot(root)), false, '旧槽不得被创建');
    assert.ok(fs.existsSync(path.join(newSlot(root), 'README.md')), 'README 须在所选库内');
    assert.equal(fs.existsSync(wikiDir(root)), false, '接入不得创建 Wiki 目录');
    assert.equal(fs.existsSync(path.join(root, '.gitignore')), false, '接入不得创建 .gitignore');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('已有 README 更新为模板并备份旧字节', () => {
  // Given 一个已建好核心三件套的新库，库里已有普通 README.md（用户手写）
  const root = temp();
  try {
    fs.mkdirSync(newSlot(root), { recursive: true });
    fs.writeFileSync(path.join(newSlot(root), 'memory.md'), '<!-- <psm-store version="1" next_id="0001" group_dimension="" /> -->\n');
    fs.writeFileSync(path.join(newSlot(root), 'config.yaml'), 'version: 1\nauto_load: true\nauto_save: true\nauto_rate: true\nload_mode: relevant\nmax_context_tokens: 4096\nmax_records: 24\nmin_confidence: 0\nmin_utility: 0\nmin_freshness: 0\n');
    fs.writeFileSync(path.join(newSlot(root), 'evidence.jsonl'), '');
    const readme = path.join(newSlot(root), 'README.md');
    const original = '# 用户自己的说明\n保留我\n';
    fs.writeFileSync(readme, original);

    // When 预检并确认接入
    const preview = planSetupWithSnapshot({ projectRoot: root });
    assert.equal(preview.readme.action, 'update', '已有普通 README 的计划是更新');
    const result = runSetup({ projectRoot: root, confirmed: true, approvedPlan: preview.plan ?? preview });

    // Then README 更新为当前模板，旧字节保存在唯一备份中
    assert.ok(result.ok, `接入应成功：${result.errors.join('；')}`);
    assert.equal(fs.readFileSync(readme, 'utf8'), renderLibraryReadme(), 'README 应更新为当前模板');
    const backups = fs.readdirSync(path.join(newSlot(root), 'backups'));
    assert.equal(backups.length, 1, '应生成一份 README 备份');
    assert.match(backups[0], /^README\.md\.bak-/);
    assert.equal(fs.readFileSync(path.join(newSlot(root), 'backups', backups[0]), 'utf8'), original, '备份须保留旧字节');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('首个确认 Wiki 页：创建固定根、页与索引，并可回读', async () => {
  // Given 一个已接入的新库项目
  const root = temp();
  try {
    const preview = planSetupWithSnapshot({ projectRoot: root });
    assert.ok(runSetup({ projectRoot: root, confirmed: true, approvedPlan: preview.plan ?? preview }).ok);

    // When 预览一页 Wiki 并确认写入
    const plan = planWikiPreview({ pages: [{ path: 'ssh.md', content: '# SSH 排查\n', evidence: '本轮实测连接被拒时先查服务状态', indexUpdates: [{ path: 'index.md', snippet: 'SSH 排查', title: 'SSH 排查' }] }] });
    const handle = createWikiConfirmHandle(plan);
    const envelopes = handle.items.map((item) => ({ kind: item.kind, key: item.key, confirm_token: handle.token, content: item.content, path: item.path }));
    const applied = await applyConfirmedWikiWrites(handle, defaultWikiIo(root), { confirmed: envelopes });

    // Then 固定 Wiki 根、页与索引都建在 .psm/wiki/ 下，且可回读
    assert.ok(fs.existsSync(wikiDir(root)), '首次确认才创建 Wiki 根');
    assert.ok(fs.existsSync(path.join(wikiDir(root), 'ssh.md')), '页须写入');
    assert.ok(fs.existsSync(path.join(wikiDir(root), 'index.md')), '索引须写入');
    assert.match(fs.readFileSync(path.join(wikiDir(root), 'index.md'), 'utf8'), /SSH 排查/);
    assert.ok(applied);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('选址漂移拒写：预检后库目录形态变化，确认执行被拒且不写入', () => {
  // Given 一个全新项目根
  const root = temp();
  try {
    // When 先预检（此刻 .psm 不存在，身份绑定「缺失」），再把 .psm 创建出来并放入
    // 无关内容（身份漂移到「已存在目录」），然后确认执行
    const preview = planSetupWithSnapshot({ projectRoot: root });
    fs.mkdirSync(newSlot(root), { recursive: true });
    fs.writeFileSync(path.join(newSlot(root), 'foreign.txt'), 'someone else');
    const before = snapshotTree(root);

    const result = runSetup({ projectRoot: root, confirmed: true, approvedPlan: preview.plan ?? preview });

    // Then 拒绝执行：批准绑定的是旧预览（不同库身份），不得把授权转到另一现场
    assert.equal(result.ok, false, '选址漂移时不得执行写入');
    assert.ok(result.errors.length > 0);
    assert.deepEqual(snapshotTree(root), before, '库目录与根规则均不得写入');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Given 新库的接入批准；When 启动实际 init 前 .psm 被换成指向项目外的链接；Then 不建库、不补根规则。
test('接入批准后、实际 init 前库目录被换成链接时拒写', (t) => {
  const root = temp();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-smoke-outside-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const preview = planSetupWithSnapshot({ projectRoot: root });
  let drifted = false;
  const runCli = ({ args }) => {
    if (args[0] === 'init' && !args.includes('--dry-run')) {
      drifted = true;
      fs.symlinkSync(outside, newSlot(root), 'junction');
    }
    try {
      const stdout = execFileSync(process.execPath, [path.join(here, '../scripts/memory.mjs'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { stdout, status: 0 };
    } catch (error) {
      return { status: error.status, stdout: error.stdout, stderr: error.stderr };
    }
  };
  const result = runSetup({ projectRoot: root, confirmed: true, approvedPlan: preview, runCli });
  assert.ok(drifted);
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(path.join(outside, 'memory.md')), false, '链接目标不得被写入');
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
});

// Given 新库的收尾预览；When 确认前库目录被换成内容相同的副本；Then 两类旧确认都失效，库字节不变。
test('收尾选址漂移时短判断与 Wiki 确认均失效', async (t) => {
  const root = temp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preview = planSetupWithSnapshot({ projectRoot: root });
  assert.ok(runSetup({ projectRoot: root, confirmed: true, approvedPlan: preview }).ok);
  const session = new MemorySession({ projectRoot: root });
  await session.beginTask({ task_id: 'slot-drift', query: '库目录漂移' });
  const end = await session.endTask({
    wikiPages: [{ path: 'drift.md', content: '# 新库主题', evidence: '隔离项目实测' }],
    conclusions: [{ type: 'fact', content: '计划只写入新库', verified: true, isNew: true, conflictFree: true, evidence: '隔离项目实测' }],
  });
  assert.equal(end.savePreview.items.length, 1);
  assert.equal(end.wikiPreview.items.length, 1);
  // 换掉库目录的物理身份：挪走再原样复制回来，内容相同但目录身份不同。
  const moved = path.join(root, 'moved-away');
  fs.renameSync(newSlot(root), moved);
  fs.cpSync(moved, newSlot(root), { recursive: true });
  fs.rmSync(moved, { recursive: true, force: true });
  const before = snapshotTree(root);
  const wiki = await session.applyWikiConfirmations(end.wikiPreview.items);
  const save = await session.applyConfirmations(end.savePreview.items);
  assert.deepEqual(snapshotTree(root), before);
  assert.equal(wiki.items[0].status, 'stale-confirmation');
  assert.equal(save.items[0].status, 'stale-confirmation');
});

// Given 新库已生成一次接入计划；When 同名目录被替换为内容完全相同的副本；Then 仍必须重新批准。
test('同名库的物理目录换掉时不复用接入批准', (t) => {
  const root = temp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const initial = planSetupWithSnapshot({ projectRoot: root });
  assert.ok(runSetup({ projectRoot: root, confirmed: true, approvedPlan: initial }).ok);
  const preview = planSetupWithSnapshot({ projectRoot: root });
  const moved = path.join(root, 'backup');
  fs.renameSync(newSlot(root), moved);
  fs.cpSync(moved, newSlot(root), { recursive: true });
  const before = snapshotTree(root);
  const result = runSetup({ projectRoot: root, confirmed: true, approvedPlan: preview });
  assert.equal(result.ok, false);
  assert.deepEqual(snapshotTree(root), before);
});
