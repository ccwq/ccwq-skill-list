import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCli } from '../scripts/psm-cli-core.mjs';
import { selectDataRoot, dataRootIdentity } from '../scripts/data-root.mjs';

// migrate-slot 契约（4.0.0）：旧目录 .project-self-memory/ 的一次性搬迁。
// 两段式：默认只读预览，--apply 才落盘；先复制、逐文件 SHA-256 校验通过后才删
// 旧目录；任一步失败都清理本次创建的新目录，旧目录原封不动。

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../scripts/memory.mjs');
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-migrate-'));
const legacyBase = (root) => path.join(root, '.project-self-memory');
const newBase = (root) => path.join(root, '.psm');

const run = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8' });
const tryRun = (root, ...argv) => {
  try { return { ok: true, out: run(root, ...argv), err: '' }; }
  catch (error) { return { ok: false, out: error.stdout ?? '', err: `${error.stderr ?? ''}${error.stdout ?? ''}` }; }
};

/** 在子进程里跑一段内联 ESM（用于注入故障后观察进程退出与磁盘现场）。 */
const tryRunScript = (snippet) => {
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', snippet], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, out, err: '' };
  } catch (error) {
    return { ok: false, out: error.stdout ?? '', err: `${error.stderr ?? ''}${error.stdout ?? ''}` };
  }
};

/** 布置一个内容确定的旧库。 */
function plantLegacy(root, { withLock = false } = {}) {
  fs.mkdirSync(path.join(legacyBase(root), 'backups'), { recursive: true });
  fs.writeFileSync(path.join(legacyBase(root), 'memory.md'), '<!-- <psm-store version="1" next_id="0002" group_dimension="" /> -->\n<!-- <psm id="0001" type="fact" status="active" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n旧库经验\n');
  fs.writeFileSync(path.join(legacyBase(root), 'config.yaml'), 'version: 1\nauto_load: true\nauto_save: true\nauto_rate: true\nload_mode: relevant\nmax_context_tokens: 4096\nmax_records: 24\nmin_confidence: 0\nmin_utility: 0\nmin_freshness: 0\n');
  fs.writeFileSync(path.join(legacyBase(root), 'evidence.jsonl'), '');
  fs.writeFileSync(path.join(legacyBase(root), 'backups', 'memory-old.md'), '备份内容\n');
  if (withLock) fs.writeFileSync(path.join(legacyBase(root), 'memory.lock'), '{"pid":1}');
}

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

test('预览：只读输出计划，源与目标都零写入', () => {
  // Given 一个完整旧库，没有 .psm/
  const root = temp();
  try {
    plantLegacy(root);
    const before = snapshotTree(root);

    // When 运行默认（预览）模式
    const plan = JSON.parse(run(root, 'migrate-slot'));

    // Then 输出源、目标、逐文件哈希与就绪状态；现场字节不变，.psm 不出现
    assert.equal(plan.command, 'migrate-slot');
    assert.equal(plan.mode, 'preview');
    assert.equal(plan.source, legacyBase(root));
    assert.equal(plan.target, newBase(root));
    assert.equal(plan.ready, true);
    assert.deepEqual(plan.blockers, []);
    assert.deepEqual(plan.files.map((f) => f.path).sort(), ['.gitignore', 'config.yaml', 'evidence.jsonl', 'memory.md', path.join('backups', 'memory-old.md')].sort());
    assert.equal(plan.files.find((f) => f.path === '.gitignore').generated, true, '源无 .gitignore 时标记为迁移生成');
    for (const f of plan.files) assert.match(f.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(snapshotTree(root), before, '预览必须零写入');
    assert.equal(fs.existsSync(newBase(root)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('应用：逐字节搬迁，旧目录删除，锁文件不迁移', () => {
  // Given 一个完整旧库（含一个陈旧锁文件）
  const root = temp();
  try {
    plantLegacy(root, { withLock: true });
    const sourceSnapshot = snapshotTree(legacyBase(root));

    // When 确认后执行 --apply
    const result = JSON.parse(run(root, 'migrate-slot', '--apply'));

    // Then 报告搬迁完成；.psm 内容与旧库逐字节一致；旧目录已删除
    assert.equal(result.mode, 'apply');
    assert.equal(result.migrated_files, 5);
    assert.deepEqual(result.generated_files, ['.gitignore']);
    const migrated = snapshotTree(newBase(root));
    for (const [key, value] of Object.entries(sourceSnapshot)) {
      if (key === 'memory.lock') continue;
      assert.deepEqual(migrated[key], value, `${key} 须逐字节一致`);
    }
    const generated = migrated['.gitignore'].toString('utf8');
    assert.match(generated, /^backups\/$/m, '迁移生成的 .gitignore 须忽略 backups/');
    assert.equal(fs.existsSync(legacyBase(root)), false, '校验通过后旧目录才被删除');
    // 锁文件是进程瞬态状态，不迁移
    assert.equal(fs.existsSync(path.join(newBase(root), 'memory.lock')), false);
    assert.ok(result.skipped.some((s) => s.path === 'memory.lock'), '锁文件须在 skipped 里报告');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Given：旧库里已有用户自己的 .gitignore
 * When：预览并执行 migrate-slot --apply
 * Then：预览不标记 generated；迁移后 .psm/.gitignore 与源逐字节一致（不覆盖为默认内容）
 * 背景：源已有库内忽略文件时迁移必须原样保留
 */
test('源已有 .gitignore 时迁移原样保留，不生成默认内容', () => {
  // Given 旧库内已有自定义 .gitignore
  const root = temp();
  try {
    plantLegacy(root);
    const custom = 'backups/\n# 旧库自定义\n*.bak\n';
    fs.writeFileSync(path.join(legacyBase(root), '.gitignore'), custom);

    // When 预览并执行迁移
    const plan = JSON.parse(run(root, 'migrate-slot'));
    assert.equal(plan.files.find((f) => f.path === '.gitignore').generated, undefined, '源已有 .gitignore 不得标记 generated');
    const result = JSON.parse(run(root, 'migrate-slot', '--apply'));

    // Then .psm/.gitignore 与源逐字节一致，generated_files 为空
    assert.deepEqual(result.generated_files, []);
    assert.equal(fs.readFileSync(path.join(newBase(root), '.gitignore'), 'utf8'), custom);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('应用后库立即可用：状态有效且数据目录指向 .psm', () => {
  // Given 一个完整旧库
  const root = temp();
  try {
    plantLegacy(root);
    run(root, 'migrate-slot', '--apply');

    // When 迁移后查询库状态与读取记录
    const status = JSON.parse(run(root, 'library-status'));
    const read = run(root, 'read');

    // Then 不再是待迁移；数据目录是 .psm；旧记录可读
    assert.equal(status.state, 'valid');
    assert.equal(status.data_root, newBase(root));
    assert.equal(status.migration_source, null);
    assert.ok(read.includes('旧库经验'), '迁移后旧记录须可读');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('目标已存在：拒绝执行，两侧数据都不动', () => {
  // Given 旧库完整，且 .psm/ 已存在并带有自己的数据
  const root = temp();
  try {
    plantLegacy(root);
    fs.mkdirSync(newBase(root), { recursive: true });
    fs.writeFileSync(path.join(newBase(root), 'memory.md'), '别人的库\n');
    const before = snapshotTree(root);

    // When 预览与 --apply
    const plan = JSON.parse(run(root, 'migrate-slot'));
    const applied = tryRun(root, 'migrate-slot', '--apply');

    // Then 预览列出阻断项；应用被拒；两侧字节不变（不合并、不覆盖）
    assert.equal(plan.ready, false);
    assert.ok(plan.blockers.some((b) => b.includes('目标已存在')));
    assert.equal(applied.ok, false);
    assert.match(applied.err, /目标已存在/);
    assert.deepEqual(snapshotTree(root), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('源不存在：拒绝执行，不创建任何目录', () => {
  // Given 一个没有任何库目录的全新项目根
  const root = temp();
  try {
    // When 预览与 --apply
    const plan = JSON.parse(run(root, 'migrate-slot'));
    const applied = tryRun(root, 'migrate-slot', '--apply');

    // Then 报告源不存在；应用被拒；不创建 .psm
    assert.equal(plan.ready, false);
    assert.ok(plan.blockers.some((b) => b.includes('源目录不存在')));
    assert.equal(applied.ok, false);
    assert.equal(fs.existsSync(newBase(root)), false);
    assert.equal(fs.existsSync(legacyBase(root)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('源是符号链接：拒绝执行，链接目标不被读取或写入', () => {
  // Given 旧目录位置是一个指向项目外的目录链接
  const root = temp();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-migrate-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'memory.md'), '项目外的数据\n');
    fs.symlinkSync(outside, legacyBase(root), 'junction');

    // When 预览与 --apply
    const plan = JSON.parse(run(root, 'migrate-slot'));
    const applied = tryRun(root, 'migrate-slot', '--apply');

    // Then 报告源不是普通目录；应用被拒；链接目标字节不变
    assert.equal(plan.ready, false);
    assert.ok(plan.blockers.some((b) => b.includes('不是普通目录')));
    assert.equal(applied.ok, false);
    assert.equal(fs.readFileSync(path.join(outside, 'memory.md'), 'utf8'), '项目外的数据\n');
    assert.equal(fs.existsSync(newBase(root)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('中途失败回滚：复制阶段出错时旧目录原封不动、不留半成品', () => {
  // Given 一个完整旧库，以及一个在复制阶段必定失败的 fs（故障注入）
  const root = temp();
  try {
    plantLegacy(root);
    const before = snapshotTree(root);

    // 迁移失败会走 die() → process.exit，因此回滚必须在子进程里观察：
    // 进程退出码与磁盘现场才是断言对象。
    const coreUrl = pathToFileURL(path.resolve(here, '../scripts/psm-cli-core.mjs')).href;
    const rootUrl = pathToFileURL(path.resolve(here, '../scripts/data-root.mjs')).href;
    const snippet = `
      import fs from 'node:fs';
      import path from 'node:path';
      import crypto from 'node:crypto';
      import http from 'node:http';
      import process from 'node:process';
      const { createCli } = await import(${JSON.stringify(coreUrl)});
      const { selectDataRoot, dataRootIdentity } = await import(${JSON.stringify(rootUrl)});
      const failingFs = { ...fs, cpSync() { throw Error('注入的复制失败'); } };
      const instance = createCli({
        fs: failingFs, path, crypto, process, http,
        store: {}, lock: {}, ledger: {}, tags: {}, cache: {}, server: {}, page: {},
        release: { runtimeVersion: '0', knownRuntimeHashes: [], knownViewerHashes: [] },
        bundle: false, selfPath: ${JSON.stringify(path.join(here, '../scripts/memory.mjs'))},
        selectDataRoot, dataRootIdentity,
      });
      await instance.run(['migrate-slot', '--apply', '--project-root', ${JSON.stringify(root)}]);
    `;

    // When 执行 --apply，复制阶段抛错
    const result = tryRunScript(snippet);

    // Then 非零退出并报告已回滚；旧目录逐字节不变；不留下 .psm 或暂存目录
    assert.equal(result.ok, false, '复制失败必须以非零退出');
    assert.match(result.err, /迁移失败，已回滚/);
    assert.deepEqual(snapshotTree(root), before, '旧目录必须原封不动');
    assert.equal(fs.existsSync(newBase(root)), false, '不得留下半成品目标目录');
    const leftovers = fs.readdirSync(root).filter((n) => n.includes('.migrating-'));
    assert.deepEqual(leftovers, [], '不得留下暂存目录');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
