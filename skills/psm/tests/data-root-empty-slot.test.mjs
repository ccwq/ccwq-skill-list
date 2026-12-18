import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { selectDataRoot } from '../scripts/data-root.mjs';

// 工单 14 选址纠偏回归（用户确认口径 §2.1）：
// 「已有 .project-self-memory/ 就沿用、没有旧目录才选 .psm/，两者并存用旧」。
// 空 = 所选库的缺库状态，归 §2 状态表处理，不是改选新目录的理由。
// 选址与库状态分层：selectDataRoot 只看「目录形态」，缺库/半初始化/损坏由
// libraryState 在选定目录上判定。

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-14-slot-'));

test('空旧目录：仍选旧槽（空是缺库状态，不是改选 .psm 的理由）', () => {
  // Given 一个只有空 .project-self-memory/ 的项目根
  const root = temp();
  try {
    fs.mkdirSync(path.join(root, '.project-self-memory'));

    // When 选址
    const picked = selectDataRoot(root);

    // Then 选旧槽；空在 diagnostics 里如实报告，但槽位不改
    assert.equal(picked.slot, 'legacy');
    assert.equal(picked.dir, path.join(root, '.project-self-memory'));
    assert.equal(picked.slotReason, undefined, '不得携带 legacy-empty 改选理由');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('空旧目录与 .psm 并存：仍选旧槽并报并存，不动任一侧', () => {
  // Given 空旧槽与 .psm/ 同时存在
  const root = temp();
  try {
    fs.mkdirSync(path.join(root, '.project-self-memory'));
    fs.mkdirSync(path.join(root, '.psm'));
    fs.writeFileSync(path.join(root, '.psm', 'user-data.txt'), 'keep');

    // When 选址
    const picked = selectDataRoot(root);

    // Then 选旧槽、并存报告成立；两侧目录原样
    assert.equal(picked.slot, 'legacy');
    assert.equal(picked.dir, path.join(root, '.project-self-memory'));
    assert.ok(picked.coexistence, '并存须报告');
    assert.equal(picked.coexistence.used, path.join(root, '.project-self-memory'));
    assert.equal(picked.coexistence.unused, path.join(root, '.psm'));
    assert.equal(fs.readFileSync(path.join(root, '.psm', 'user-data.txt'), 'utf8'), 'keep');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
