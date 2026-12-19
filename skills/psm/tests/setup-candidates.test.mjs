// 工单10 切片3：/psm --setup 的旧候选报告（spec §6.1）。
//
// 契约：旧 cache.jsonl 与正式 memory.md、evidence.jsonl 可确认相互独立时，接入
// 预检在计划里报告未审数量和位置；不以清空为接入条件；不自动召回、批准、删除
// 或改写旧候选文件，不迁移数据目录。预检仍零写入。
//
// 独立性判定（保守，只读）：正式库三文件（memory.md / evidence.jsonl / config.yaml）
// 齐备且可解析、cache.jsonl 可整体解析为候选条目 → 两库独立成立；cache.jsonl
// 缺失或为空 → 无未审候选（count 0）；cache.jsonl 损坏或库不可读 → independence
// 为 unknown，只报位置不报数量，不猜。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../scripts/memory.mjs');
const { planSetup } = await import('../scripts/setup-preflight.mjs');

const runCli = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-setup-cand-'));

const candidateLine = (eventId, content, source = 'old-session') => JSON.stringify({
  event_id: eventId, type: 'add', target_refid: null, target_record_version: null,
  base_content: null,
  payload: { content, record_type: 'fact', group: null }, evidence: {},
  source, created_at: '2026-09-01T00:00:00Z', processed_at: null, status: 'pending',
});

/** 旧槽有效库 + N 条 pending 旧候选。 */
function legacyProject({ candidates = 0 } = {}) {
  const root = temp();
  fs.mkdirSync(path.join(root, '.project-self-memory'));
  runCli(root, 'init');
  fs.writeFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'),
    // 32 位 hex id：a + 2 位序号 + 29 位固定尾巴
    Array.from({ length: candidates }, (_, i) => candidateLine(`a${String(i).padStart(2, '0')}b2c3d4e5f601728394a5b6c7d8e9f`, `旧候选${i}`)).join('\n') + (candidates ? '\n' : ''));
  return root;
}

/** 项目树逐文件快照（含内容哈希），证明预检零写入。 */
function snapshotTree(root) {
  const out = {};
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) { out[`${rel}/`] = 'dir'; walk(full); }
      else out[rel] = fs.readFileSync(full).toString('hex');
    }
  };
  walk(root);
  return out;
}

test('setup preflight reports unreviewed legacy candidates', async (t) => {

  await t.test('独立成立时：报告未审数量与位置，接入不被阻断', () => {
    /**
     * Given：旧槽有效库 + 2 条 pending 旧候选（cache.jsonl 与正式三文件齐备可解析）
     * When：运行只读预检 planSetup
     * Then：plan.legacyCandidates = { independent: true, count: 2, file: 库内 cache.jsonl
     *       路径 }；blocked 不因候选而变 true；cache.jsonl 字节不变
     * 背景：spec §6.1「接入提示未审数量和位置，不要求先清空」
     */
    const root = legacyProject({ candidates: 2 });
    const cachePath = path.join(root, '.project-self-memory', 'cache.jsonl');
    const before = fs.readFileSync(cachePath, 'utf8');
    const plan = planSetup({ projectRoot: root });
    assert.ok(plan.legacyCandidates, '计划带 legacyCandidates 报告');
    assert.equal(plan.legacyCandidates.independent, true);
    assert.equal(plan.legacyCandidates.count, 2);
    assert.equal(plan.legacyCandidates.file, cachePath);
    assert.equal(plan.blocked, false, '未审候选不以清空为接入条件');
    assert.equal(fs.readFileSync(cachePath, 'utf8'), before, '预检不改旧候选文件');
  });

  await t.test('无旧候选时：count 0，不生成空报告噪音', () => {
    /**
     * Given：旧槽有效库，无 cache.jsonl
     * When：运行只读预检
     * Then：legacyCandidates.count = 0；independent = true（无候选即无依赖冲突）；
     *       file 仍给实际路径便于展示
     * 背景：全新库接入不出现「未审候选」误导
     */
    const root = legacyProject({ candidates: 0 });
    const plan = planSetup({ projectRoot: root });
    assert.equal(plan.legacyCandidates.count, 0);
    assert.equal(plan.legacyCandidates.independent, true);
    assert.ok(plan.legacyCandidates.file.endsWith('cache.jsonl'));
  });

  await t.test('候选文件损坏时：independence unknown，只报位置不报数量，不猜', () => {
    /**
     * Given：旧槽有效库 + cache.jsonl 含一行非法 JSON
     * When：运行只读预检
     * Then：independent = null（unknown）、count = null、file 给出位置、reason 说明
     *       可解析性失败；blocked 不因此翻转（报告性质，非阻断条件）
     * 背景：「可确认相互独立」才报数量；确认不了只报位置，绝不猜
     */
    const root = legacyProject({ candidates: 1 });
    const cachePath = path.join(root, '.project-self-memory', 'cache.jsonl');
    fs.writeFileSync(cachePath, `${candidateLine('d1b2c3d4e5f601728394a5b6c7d8e9f', '好候选')}\n{坏行\n`);
    const plan = planSetup({ projectRoot: root });
    assert.equal(plan.legacyCandidates.independent, null);
    assert.equal(plan.legacyCandidates.count, null);
    assert.equal(plan.legacyCandidates.file, cachePath);
    assert.match(plan.legacyCandidates.reason, /解析|损坏/);
  });

  await t.test('预检全程零写入：报告旧候选不触碰任何项目文件', () => {
    /**
     * Given：旧槽有效库 + 旧候选，项目树快照
     * When：运行只读预检
     * Then：项目树逐文件逐字节一致（含 cache.jsonl 与凭据区）
     * 背景：预检只读边界（工单05 既有契约）不因新增报告被破坏
     */
    const root = legacyProject({ candidates: 1 });
    const before = snapshotTree(root);
    planSetup({ projectRoot: root });
    assert.deepEqual(snapshotTree(root), before, '预检零写入');
  });
});
