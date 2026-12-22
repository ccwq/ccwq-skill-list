import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 接线契约：CLI 读/显式 init 的单槽选址（4.0.0）。
// 从根状态到实际 memory/config/evidence/lock 必须同一库（.psm/）；只有旧目录、
// 无 .psm/ 的项目必须判为待迁移并停用全部读写。

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
const run = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8' });
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-wire-'));
const newBase = (root) => path.join(root, '.psm');
const legacyBase = (root) => path.join(root, '.project-self-memory');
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

/** 运行 CLI 并捕获失败（不抛），返回 { ok, out, err }。 */
function tryRun(root, ...argv) {
  try {
    return { ok: true, out: run(root, ...argv), err: '' };
  } catch (error) {
    return { ok: false, out: error.stdout ?? '', err: `${error.stderr ?? ''}${error.stdout ?? ''}` };
  }
}

test('新项目：init 建库于 .psm，后续 add/read 同库且旧目录不存在', () => {
  // Given 全新空项目根
  const root = temp();
  try {
    // When 显式 init，然后 add 一条经验再 read
    assert.equal(run(root, 'init').trim(), 'PSM_INITIALIZED');
    const id = addRecord(root, '新项目经验');
    const read = run(root, 'read');

    // Then 库三件套都在 .psm/；旧目录从不出现；read 命中刚写入的记录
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

test('只有旧库：读写全部停用，判为待迁移且不建 .psm', () => {
  // Given 一个只有完整旧库、没有 .psm/ 的项目根
  const root = temp();
  try {
    plantLegacyLibrary(root);
    const before = fs.readFileSync(memoryOf(legacyBase(root)), 'utf8');

    // When 读、写与 init
    const read = tryRun(root, 'read');
    const add = tryRun(root, 'add', '--type', 'fact', '--content-file', (() => {
      const body = path.join(root, 'body.txt');
      fs.writeFileSync(body, '待迁移写入');
      return body;
    })());
    const init = tryRun(root, 'init');

    // Then 三者都被拒绝并给出迁移指引；旧库字节不变；.psm 不被创建
    for (const [name, result] of [['read', read], ['add', add], ['init', init]]) {
      assert.equal(result.ok, false, `${name} 须被拒绝`);
      assert.match(result.err, /已废弃的旧库目录/, `${name} 须说明待迁移`);
      assert.match(result.err, /migrate-slot/, `${name} 须给出迁移命令`);
    }
    assert.equal(fs.readFileSync(memoryOf(legacyBase(root)), 'utf8'), before, '旧库不得被写入');
    assert.equal(fs.existsSync(newBase(root)), false, '不得在旧库旁建 .psm');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('两库并存：读写固定 .psm，旧目录数据不动', () => {
  // Given 旧库完整、.psm/ 也存在且已 init
  const root = temp();
  try {
    plantLegacyLibrary(root);
    fs.mkdirSync(newBase(root), { recursive: true });
    assert.equal(run(root, 'init').trim(), 'PSM_INITIALIZED');
    const legacyBefore = fs.readFileSync(memoryOf(legacyBase(root)), 'utf8');

    // When add 一条经验
    const id = addRecord(root, '并存写入');

    // Then 新记录落 .psm；旧目录字节不动；锁也不落旧目录
    assert.ok(fs.readFileSync(memoryOf(newBase(root)), 'utf8').includes('并存写入'), '新记录须落 .psm');
    assert.equal(fs.readFileSync(memoryOf(legacyBase(root)), 'utf8'), legacyBefore, '旧目录数据须原样');
    assert.equal(fs.existsSync(path.join(legacyBase(root), 'memory.lock')), false, '锁不得落旧目录');
    assert.ok(id, 'add 须成功');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('.psm 路径异常（目录链接）：读写拒绝且不建库', () => {
  // Given .psm 位置是一个指向项目外的目录链接
  const root = temp();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-wire-outside-'));
  try {
    fs.symlinkSync(outside, newBase(root), 'junction');

    // When 读取（只读诊断）与 add（写入）
    const read = tryRun(root, 'read');
    const add = tryRun(root, 'add', '--type', 'fact', '--content-file', (() => {
      const body = path.join(root, 'body.txt');
      fs.writeFileSync(body, '异常路径写入');
      return body;
    })());

    // Then 明示目录异常；写被拒绝；链接目标不得被写入
    assert.equal(read.ok, false, '读须拒绝');
    assert.match(read.err, /符号链接/);
    assert.equal(add.ok, false, 'add 须拒绝（链接形态不能安全当库目录）');
    assert.equal(fs.existsSync(path.join(outside, 'memory.md')), false, '链接目标不得被写入');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
