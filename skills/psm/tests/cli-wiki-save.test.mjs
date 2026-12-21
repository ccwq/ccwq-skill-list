import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// 两个交付面：单文件产物（实际交付面）与源码入口（维护面）。
// 显式 Wiki 写入在两者上必须行为一致：产物漏接写入链路时，用户拿到的是
// 「未知命令」，而维护面照样全绿。
const CLI_ENTRIES = [
  { label: '单文件产物 runtime-dist/psm-cli.js', cli: fileURLToPath(new URL('../runtime-dist/psm-cli.js', import.meta.url)) },
  { label: '源码入口 scripts/memory.mjs', cli: fileURLToPath(new URL('../scripts/memory.mjs', import.meta.url)) },
];

for (const entry of CLI_ENTRIES) {
// Given：有效但尚无 Wiki 的库与一份含正文、证据和索引追加的提案。
// When：预览、修改提案后提交旧版本，再明确应用原预览并读取核对。
// Then：预览和过期提交不建 Wiki，批准只写该页及索引，不碰短记忆与账本。
test(`显式 Wiki 保存绑定已批准提案且不动短记忆（${entry.label}）`, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-wiki-save-'));
  t.diagnostic(`临时夹具：${root}`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [entry.cli, '--project-root', root, ...args], { encoding: 'utf8', timeout: 8000 });
  const json = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(run('init', '--no-gitignore').status, 0);
  const store = path.join(root, '.psm');
  const before = fs.readFileSync(path.join(store, 'memory.md'));
  const evidence = fs.readFileSync(path.join(store, 'evidence.jsonl'));
  const target = path.join(root, 'proposal.json');
  const args = ['wiki', 'save', '--proposal-file', target];
  const page = { path: 'probe.md', content: '# 核验步骤\n', evidence: '确认后的步骤记录', indexUpdates: [{ path: 'index.md', snippet: '- [核验步骤](probe.md)' }] };
  const write = (proposal) => fs.writeFileSync(target, JSON.stringify(proposal));
  write(page);
  const preview = json(...args);
  const wiki = path.join(store, 'wiki');
  assert.equal(preview.status, 'ready');
  assert.equal(fs.existsSync(wiki), false);
  write({ ...page, content: '# 不同正文\n' });
  assert.equal(run(...args, '--apply', preview.revision).status, 1);
  assert.equal(fs.existsSync(wiki), false);
  write(page);
  assert.equal(json(...args, '--apply', preview.revision).status, 'written');
  assert.equal(fs.readFileSync(path.join(wiki, 'probe.md'), 'utf8'), page.content);
  assert.equal(fs.readFileSync(path.join(wiki, 'index.md'), 'utf8'), `${page.indexUpdates[0].snippet}\n`);
  assert.equal(json(...args).status, 'already-done');
  const more = { ...page, indexUpdates: [{ path: 'index.md', snippet: '- [核验步骤](probe.md) — 适用环境' }] };
  const pageBefore = fs.statSync(path.join(wiki, 'probe.md'), { bigint: true });
  write(more);
  assert.equal(json(...args, '--apply', json(...args).revision).status, 'written');
  assert.equal(fs.statSync(path.join(wiki, 'probe.md'), { bigint: true }).ino, pageBefore.ino);
  assert.match(fs.readFileSync(path.join(wiki, 'index.md'), 'utf8'), /适用环境/);
  write({ ...page, content: '# 不要覆盖\n' });
  assert.equal(json(...args).status, 'conflict');
  write({ ...page, path: '../outside.md' });
  assert.equal(run(...args).status, 1);
  assert.deepEqual(fs.readFileSync(path.join(store, 'memory.md')), before);
  assert.deepEqual(fs.readFileSync(path.join(store, 'evidence.jsonl')), evidence);
});
}
