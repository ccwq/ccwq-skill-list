import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createCli } from '../scripts/psm-cli-core.mjs';
import { selectDataRoot } from '../scripts/data-root.mjs';

// 工单 14 接线契约：核心内置选址缺省实现与 data-root 模块必须同口径。
// 两份语义副本只允许一处漂移，否则 CLI 与随包运行时会对同一项目选不同库。

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = createCli({
  fs, path, crypto, process, http,
  store: {}, lock: {}, ledger: {}, tags: {}, cache: {}, server: {}, page: {},
  release: { runtimeVersion: '0', knownRuntimeHashes: [], knownViewerHashes: [] },
  bundle: false, selfPath: path.join(here, '..', 'scripts', 'memory.mjs'),
});
const builtin = cli.builtinSelectDataRoot;

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-14-parity-'));
const storeHeader = (next = '0001') => `<!-- <psm-store version="1" next_id="${next}" group_dimension="" /> -->\n`;
const record = (id, content) => `<!-- <psm id="${id}" type="fact" status="active" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n${content}\n`;

/**
 * Given：四种目录形态（无库 / 完整旧库 / 空旧槽 / 旧槽为链接）
 * When：模块选址与核心内置副本各自选址
 * Then：槽位与目录完全一致（槽位是唯一决定写入目标的事实）
 * 防回归：两份语义副本漂移，CLI 与随包运行时对同一项目选不同库
 */
test('内置选址缺省实现与 data-root 模块口径一致', () => {
  const cases = [
    { name: '无库', setup: () => {} },
    {
      name: '完整旧库',
      setup: (root) => {
        fs.mkdirSync(path.join(root, '.project-self-memory'));
        fs.writeFileSync(path.join(root, '.project-self-memory', 'memory.md'), storeHeader('0002') + record('0001', '旧库经验'));
        fs.writeFileSync(path.join(root, '.project-self-memory', 'config.yaml'), 'version: 1\n');
        fs.writeFileSync(path.join(root, '.project-self-memory', 'evidence.jsonl'), '');
      },
    },
    { name: '空旧槽', setup: (root) => fs.mkdirSync(path.join(root, '.project-self-memory')) },
    {
      name: '旧槽为目录链接',
      setup: (root, outside) => fs.symlinkSync(outside, path.join(root, '.project-self-memory'), 'junction'),
    },
  ];
  for (const item of cases) {
    const root = temp();
    const outside = temp();
    try {
      item.setup(root, outside);
      const a = selectDataRoot(root);
      const b = builtin(root);
      assert.equal(b.slot, a.slot, `${item.name}：槽位须一致`);
      assert.equal(b.dir, a.dir, `${item.name}：目录须一致`);
      assert.equal(Boolean(b.coexistence), Boolean(a.coexistence), `${item.name}：并存报告须一致`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }
});
