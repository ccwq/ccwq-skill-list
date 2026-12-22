import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { selectDataRoot, SLOT, UNMIGRATED_SLOT } from '../scripts/data-root.mjs';

// 本文件只测目录选择模块（纯选址，零写入），不接线 CLI / setup / viewer / 核心链路。
// 4.0.0 起库目录唯一为 .psm/；旧目录名只在 .psm/ 缺失时被探测一次，用于区分
// 「真缺库」与「待迁移」。

/** 创建一个全新空项目根，用完由各用例自行清理。 */
function newProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'psm-root-'));
}

test('新项目：选址选 .psm 且零写入', () => {
  // Given 一个没有任何记忆库目录的全新项目根
  const root = newProject();
  try {
    const before = fs.readdirSync(root);

    // When 调用 selectDataRoot 做纯选址
    const picked = selectDataRoot(root);

    // Then 选中 .psm，且项目根内没有创建任何目录（零写入）
    assert.equal(picked.slot, 'new');
    assert.equal(picked.dir, path.join(root, SLOT));
    assert.equal(picked.legacyDir, null);
    assert.deepEqual(picked.diagnostics, []);
    assert.deepEqual(fs.readdirSync(root), before);
    assert.equal(fs.existsSync(path.join(root, SLOT)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('已有 .psm 库：直接使用，旧目录不被探测也不影响选址', () => {
  // Given 一个已有 .psm/ 库、同时残留旧目录的项目根
  const root = newProject();
  try {
    fs.mkdirSync(path.join(root, SLOT), { recursive: true });
    fs.writeFileSync(path.join(root, SLOT, 'memory.md'), '# store\n');
    fs.mkdirSync(path.join(root, UNMIGRATED_SLOT), { recursive: true });
    fs.writeFileSync(path.join(root, UNMIGRATED_SLOT, 'memory.md'), '# legacy\n');

    // When 选址
    const picked = selectDataRoot(root);

    // Then 选 .psm；旧目录既不被选中也不产生诊断（有库项目零兼容开销）
    assert.equal(picked.slot, 'new');
    assert.equal(picked.dir, path.join(root, SLOT));
    assert.equal(picked.legacyDir, null);
    assert.deepEqual(picked.diagnostics, []);
    // 两侧数据原样：选址不合并、不搬动、不删除
    assert.ok(fs.existsSync(path.join(root, SLOT, 'memory.md')));
    assert.ok(fs.existsSync(path.join(root, UNMIGRATED_SLOT, 'memory.md')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('只有旧目录、无 .psm：判为待迁移，不当活动库', () => {
  // Given 一个只有完整旧库、没有 .psm/ 的项目根
  const root = newProject();
  try {
    fs.mkdirSync(path.join(root, UNMIGRATED_SLOT), { recursive: true });
    for (const f of ['memory.md', 'config.yaml', 'evidence.jsonl']) {
      fs.writeFileSync(path.join(root, UNMIGRATED_SLOT, f), '# legacy\n');
    }

    // When 选址
    const picked = selectDataRoot(root);

    // Then 判为待迁移：选中路径仍是 .psm（未被创建），旧目录只作为迁移来源报告
    assert.equal(picked.slot, 'unmigrated');
    assert.equal(picked.dir, path.join(root, SLOT));
    assert.equal(picked.legacyDir, path.join(root, UNMIGRATED_SLOT));
    assert.ok(picked.diagnostics.some((d) => d.severity === 'unmigrated' && d.dir === path.join(root, UNMIGRATED_SLOT)));
    // 零写入：.psm 不出现，旧目录原样
    assert.equal(fs.existsSync(path.join(root, SLOT)), false);
    assert.ok(fs.existsSync(path.join(root, UNMIGRATED_SLOT, 'memory.md')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('只有空的旧目录：同样判为待迁移（空目录也是待迁移，不是缺库）', () => {
  // Given 一个只有空旧目录的项目根
  const root = newProject();
  try {
    fs.mkdirSync(path.join(root, UNMIGRATED_SLOT));

    // When 选址
    const picked = selectDataRoot(root);

    // Then 待迁移优先于缺库：提示用户迁移而不是引导重新 init 覆盖认知
    assert.equal(picked.slot, 'unmigrated');
    assert.equal(picked.legacyDir, path.join(root, UNMIGRATED_SLOT));
    assert.deepEqual(fs.readdirSync(path.join(root, UNMIGRATED_SLOT)), []);
    assert.equal(fs.existsSync(path.join(root, SLOT)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('.psm 是目录链接：拒绝当库使用，只诊断不写入', () => {
  // Given .psm 位置是一个目录链接（junction，指向项目外）
  const root = newProject();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-outside-'));
  try {
    fs.symlinkSync(outside, path.join(root, SLOT), 'junction');

    // When 选址
    const picked = selectDataRoot(root);

    // Then 诊断固定指向 .psm 路径，说明原因；不创建任何目录
    assert.equal(picked.slot, 'new');
    assert.equal(picked.dir, path.join(root, SLOT));
    assert.ok(picked.diagnostics.some((d) => d.severity === 'unusable' && d.dir === path.join(root, SLOT)));
    // 链接目标（项目外目录）原样不动
    assert.ok(fs.existsSync(outside));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('.psm 是普通文件：拒绝当库使用，只诊断不写入', () => {
  // Given .psm 位置是一个普通文件
  const root = newProject();
  try {
    fs.writeFileSync(path.join(root, SLOT), 'not a library');

    // When 选址
    const picked = selectDataRoot(root);

    // Then 给出 unusable 诊断；不创建目录、不改写该文件
    assert.equal(picked.slot, 'new');
    assert.ok(picked.diagnostics.some((d) => d.severity === 'unusable'));
    assert.equal(fs.readFileSync(path.join(root, SLOT), 'utf8'), 'not a library');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('.psm 存在时不再探测旧目录（性能边界）', () => {
  // Given 一个 .psm/ 已存在、且旧目录路径是一个无法读取的异常形态的项目根
  const root = newProject();
  try {
    fs.mkdirSync(path.join(root, SLOT), { recursive: true });
    fs.writeFileSync(path.join(root, SLOT, 'memory.md'), '# store\n');
    // 旧目录位置放一个普通文件：若实现仍去探测它，结果里会出现 legacyDir
    fs.writeFileSync(path.join(root, UNMIGRATED_SLOT), 'stray file');

    // When 选址
    const picked = selectDataRoot(root);

    // Then 完全不受旧目录影响：正常路径不做任何旧目录探测
    assert.equal(picked.slot, 'new');
    assert.equal(picked.legacyDir, null);
    assert.deepEqual(picked.diagnostics, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
