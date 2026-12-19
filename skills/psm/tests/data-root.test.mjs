import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { selectDataRoot } from '../scripts/data-root.mjs';

// 本文件是工单 14 第一切片的窄测试：只测目录选择模块（纯选址，零写入），
// 不接线 CLI / setup / viewer / 核心链路。环境变量 TEMP/TMP/TMPDIR 已由运行
// 脚本指到 worktree 内登记目录 .scratch/14-temp（见 .scratch/14-temp/REGISTRY.md）。

/** 创建一个全新空项目根，用完由各用例自行清理。 */
function newProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'psm-14-root-'));
}

test('新项目：选址选 .psm 且零写入', () => {
  // Given 一个没有任何记忆库目录的全新项目根
  const root = newProject();
  try {
    const before = fs.readdirSync(root);

    // When 调用 selectDataRoot 做纯选址
    const picked = selectDataRoot(root);

    // Then 选中新槽位 .psm，且项目根内没有创建任何目录（零写入）
    assert.equal(picked.slot, 'new');
    assert.equal(picked.dir, path.join(root, '.psm'));
    assert.deepEqual(fs.readdirSync(root), before);
    assert.equal(fs.existsSync(path.join(root, '.psm')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('已有旧库：优先沿用旧库，不选 .psm', () => {
  // Given 一个已有完整旧库 .project-self-memory/ 的项目根
  const root = newProject();
  try {
    fs.mkdirSync(path.join(root, '.project-self-memory'), { recursive: true });
    for (const f of ['memory.md', 'config.yaml', 'evidence.jsonl']) {
      fs.writeFileSync(path.join(root, '.project-self-memory', f), '# legacy\n');
    }

    // When 选址
    const picked = selectDataRoot(root);

    // Then 选旧槽位旧路径；.psm 不被选中、也不被创建
    assert.equal(picked.slot, 'legacy');
    assert.equal(picked.dir, path.join(root, '.project-self-memory'));
    assert.equal(fs.existsSync(path.join(root, '.psm')), false);
    // 旧库诊断无半初始化问题
    assert.ok(!picked.diagnostics.some((d) => d.severity === 'half-initialized'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('两库并存：仍用旧库，并明示报告未使用的新路径', () => {
  // Given 旧库完整、.psm/ 也存在的项目根
  const root = newProject();
  try {
    fs.mkdirSync(path.join(root, '.project-self-memory'), { recursive: true });
    for (const f of ['memory.md', 'config.yaml', 'evidence.jsonl']) {
      fs.writeFileSync(path.join(root, '.project-self-memory', f), '# legacy\n');
    }
    fs.mkdirSync(path.join(root, '.psm'), { recursive: true });

    // When 选址
    const picked = selectDataRoot(root);

    // Then 仍选旧库，且并存报告明示所用旧路径与未使用的新路径
    assert.equal(picked.slot, 'legacy');
    assert.ok(picked.coexistence, '并存时必须给出报告');
    assert.equal(picked.coexistence.used, path.join(root, '.project-self-memory'));
    assert.equal(picked.coexistence.unused, path.join(root, '.psm'));
    // 不合并、不搬动、不删除：两侧数据原样
    assert.ok(fs.existsSync(path.join(root, '.project-self-memory', 'memory.md')));
    assert.ok(fs.existsSync(path.join(root, '.psm')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('旧路径是目录链接：拒绝当库使用、不回退 .psm，诊断固定指向旧路径', () => {
  // Given .project-self-memory 位置是一个目录链接（junction，指向项目外）
  const root = newProject();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-14-outside-'));
  try {
    fs.symlinkSync(outside, path.join(root, '.project-self-memory'), 'junction');

    // When 选址
    const picked = selectDataRoot(root);

    // Then 不静默切换到 .psm：选中槽位仍是旧路径（供调用层固定诊断/审批目标），
    // 并给出 unusable 诊断说明原因
    assert.notEqual(picked.slot, 'new');
    assert.equal(picked.dir, path.join(root, '.project-self-memory'));
    assert.equal(fs.existsSync(path.join(root, '.psm')), false);
    assert.ok(picked.diagnostics.some((d) => d.severity === 'unusable' && d.dir === path.join(root, '.project-self-memory')));
    // 链接目标（项目外目录）原样不动
    assert.ok(fs.existsSync(path.join(outside)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('旧路径是普通文件：拒绝当库使用、不回退 .psm', () => {
  // Given .project-self-memory 位置是一个普通文件
  const root = newProject();
  try {
    fs.writeFileSync(path.join(root, '.project-self-memory'), 'not a library');

    // When 选址
    const picked = selectDataRoot(root);

    // Then 不选 .psm、不创建 .psm，诊断给出 unusable 说明
    assert.notEqual(picked.slot, 'new');
    assert.equal(picked.dir, path.join(root, '.project-self-memory'));
    assert.equal(fs.existsSync(path.join(root, '.psm')), false);
    assert.ok(picked.diagnostics.some((d) => d.severity === 'unusable'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('旧目录存在但完全为空：仍沿用旧槽（空是缺库状态，不改选 .psm）', () => {
  // Given 只有一个空 .project-self-memory/ 目录的项目根
  const root = newProject();
  try {
    fs.mkdirSync(path.join(root, '.project-self-memory'));

    // When 选址
    const picked = selectDataRoot(root);

    // Then 目录已存在即沿用旧槽；零写入（空目录原样、.psm 不出现）
    assert.equal(picked.slot, 'legacy');
    assert.equal(picked.dir, path.join(root, '.project-self-memory'));
    assert.equal(fs.existsSync(path.join(root, '.psm')), false);
    assert.deepEqual(fs.readdirSync(path.join(root, '.project-self-memory')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
