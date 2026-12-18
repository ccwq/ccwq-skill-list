import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 工单 14 接线切片 1 窄测试：CLI 读/显式 init 统一选址。
// 从根状态到实际 memory/config/evidence/lock 必须同一库；
// 覆盖新项目、旧库、并存、旧路径异常四形态。

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
const run = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8' });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-wire-'));
const legacyBase = (root) => path.join(root, '.project-self-memory');
const newBase = (root) => path.join(root, '.psm');
const memoryOf = (base) => path.join(base, 'memory.md');
const configOf = (base) => path.join(base, 'config.yaml');
const ledgerOf = (base) => path.join(base, 'evidence.jsonl');
const storeHeader = (next = '0001') => `<!-- <psm-store version="1" next_id="${next}" group_dimension="" /> -->\n`;
const record = (id, content, status = 'active') => `<!-- <psm id="${id}" type="fact" status="${status}" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n${content}\n`;
const configText = 'version: 1\nauto_load: true\nauto_save: true\nauto_rate: true\nload_mode: relevant\nmax_context_tokens: 4096\nmax_records: 24\nmin_confidence: 0\nmin_utility: 0\nmin_freshness: 0\n';

/** 布置一个完整旧库形态（手工三件套）。 */
function plantLegacyLibrary(root) {
  fs.mkdirSync(legacyBase(root), { recursive: true });
  fs.writeFileSync(memoryOf(legacyBase(root)), storeHeader('0002') + record('0001', '旧库经验'));
  fs.writeFileSync(configOf(legacyBase(root)), configText);
  fs.writeFileSync(ledgerOf(legacyBase(root)), '');
}

/** 准备任务正文文件并运行 add，返回新记录 ID。 */
function addRecord(root, content) {
  const body = path.join(root, `body-${content.length}-${Math.random().toString(36).slice(2, 7)}.txt`);
  fs.writeFileSync(body, content);
  const id = run(root, 'add', '--type', 'fact', '--content-file', body).trim();
  fs.rmSync(body, { force: true });
  return id;
}

test('新项目：init 建库于 .psm，后续 add/read 同库且旧目录不存在', () => {
  // Given 全新空项目根
  const root = temp();
  try {
    // When 显式 init，然后 add 一条经验再 read
    assert.equal(run(root, 'init').trim(), 'PSM_INITIALIZED');
    const id = addRecord(root, '新项目经验');
    const read = run(root, 'read');

    // Then 库四件套都在 .psm/；旧目录从不出现；read 命中刚写入的记录
    assert.ok(fs.existsSync(memoryOf(newBase(root))), 'memory.md 须在 .psm/');
    assert.ok(fs.existsSync(configOf(newBase(root))), 'config.yaml 须在 .psm/');
    assert.ok(fs.existsSync(ledgerOf(newBase(root))), 'evidence.jsonl 须在 .psm/');
    assert.equal(fs.existsSync(legacyBase(root)), false, '旧目录不得被创建');
    assert.ok(read.includes('新项目经验'), 'read 须命中刚写入的记录');
    assert.ok(id, 'add 须返回记录 ID');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('旧库项目：init 复用旧库不重建，add 落旧库，不建 .psm', () => {
  // Given 一个已有完整旧库的项目根
  const root = temp();
  try {
    plantLegacyLibrary(root);
    const before = fs.readFileSync(memoryOf(legacyBase(root)), 'utf8');

    // When init（应复用），随后 add
    assert.equal(run(root, 'init').trim(), 'PSM_INITIALIZED');
    const id = addRecord(root, '旧库新经验');

    // Then 记录落旧库；旧库既有内容未丢；.psm 不存在
    const after = fs.readFileSync(memoryOf(legacyBase(root)), 'utf8');
    assert.ok(after.includes('旧库新经验'), '新记录须落旧库');
    assert.ok(after.includes('旧库经验'), '既有记录不得丢失');
    assert.notEqual(after, before, 'init+add 后旧库应有变化（新增记录）');
    assert.equal(fs.existsSync(newBase(root)), false, '.psm 不得被创建');
    assert.ok(id, 'add 须返回记录 ID');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('并存项目：add 与锁固定旧库，.psm 数据不动', () => {
  // Given 旧库完整、.psm/ 也存在（内有无关文件，模拟另一工具数据）
  const root = temp();
  try {
    plantLegacyLibrary(root);
    fs.mkdirSync(newBase(root), { recursive: true });
    fs.writeFileSync(path.join(newBase(root), 'other-tool-data.txt'), 'keep me');

    // When add 一条经验
    const id = addRecord(root, '并存写入');

    // Then 新记录落旧库；.psm 内容字节不动、不新建库文件；锁固定旧库
    assert.ok(fs.readFileSync(memoryOf(legacyBase(root)), 'utf8').includes('并存写入'), '新记录须落旧库');
    assert.equal(fs.readFileSync(path.join(newBase(root), 'other-tool-data.txt'), 'utf8'), 'keep me', '.psm 数据须原样');
    assert.equal(fs.existsSync(memoryOf(newBase(root))), false, '.psm 不得新建 memory.md');
    assert.equal(fs.existsSync(path.join(newBase(root), 'memory.lock')), false, '锁不得落在 .psm');
    assert.ok(id, 'add 须成功');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('旧路径异常（目录链接）：add 拒绝写入且不回退 .psm、不建库', () => {
  // Given .project-self-memory 位置是一个指向项目外的目录链接
  const root = temp();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-wire-outside-'));
  try {
    fs.symlinkSync(outside, legacyBase(root), 'junction');

    // When 读取（只读诊断）与 add（写入）
    const read = run(root, 'read');
    const add = (() => { try { return { ok: true, out: addRecord(root, '异常路径写入') }; } catch (e) { return { ok: false, err: `${e.stderr ?? ''}${e.stdout ?? ''}` }; } })();

    // Then 读按缺库如实报告；写被拒绝；.psm 从不出现（不回退、不迁移）
    assert.ok(/未使用项目记忆库|缺库|不存在/.test(read), `读须按缺库报告，实际：${read.slice(0, 120)}`);
    assert.equal(add.ok, false, 'add 须拒绝（链接形态不能安全当库目录）');
    assert.equal(fs.existsSync(newBase(root)), false, '异常时不得回退创建 .psm');
    assert.equal(fs.existsSync(path.join(outside, 'memory.md')), false, '链接目标不得被写入');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
