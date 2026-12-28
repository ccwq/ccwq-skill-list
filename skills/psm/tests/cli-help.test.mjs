import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCli } from '../scripts/psm-cli-core.mjs';
import * as store from '../scripts/memory-store.mjs';

// Given：注入一个记录调用的选库器，任何实际选址都要失败。
// When：查询全局、读取和写入命令的帮助。
// Then：每次都正常输出说明，且不触发选库，即使没有可用的记忆库。
test('帮助在访问记忆库之前返回', async (t) => {
  const selectDataRoot = t.mock.fn(() => { throw Error('不应选库'); });
  const log = t.mock.method(console, 'log', () => {});
  const cli = createCli({
    store, lock: {}, ledger: {}, tags: {}, cache: {}, selectDataRoot,
    process: { exit: (code) => assert.fail(`意外退出：${code}`) },
  });
  const commands = [[], ['init', '--help'], ['read', '-h'], ['delete', '--ids', '0001', '--help'],
    ['help', 'wiki', 'save'], ['config', 'reset', '--help'], ['migrate-slot', '--apply', '-h']];
  for (const args of commands) await cli.run(args);
  assert.equal(log.mock.callCount(), commands.length);
  assert.equal(selectDataRoot.mock.callCount(), 0);
});

for (const entry of ['../scripts/memory.mjs', '../runtime-dist/psm-cli.js']) {
  const cli = fileURLToPath(new URL(entry, import.meta.url));
  function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-cli-help-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return (args, input = '') => {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', input });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return result;
    };
  }

  // Given：临时根没有记忆库，源码与单文件入口应遵循同一帮助契约。
  // When：空调用、请求全局或分级帮助、指定未知主题，或将 --help 作为查询正文。
  // Then：合法帮助成功，未知主题失败，哨兵后的正文不触发帮助。
  test(`${entry}: 全局帮助、子命令帮助及查询正文`, (t) => {
    const run = fixture(t);
    for (const args of [[], ['help'], ['-h'], ['--help']]) {
      const result = run(args);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /recall/);
      assert.match(result.stdout, /read/);
    }
    const recall = run(['help', 'recall']);
    assert.equal(recall.status, 0, recall.stderr);
    assert.match(recall.stdout, /--incremental/);
    assert.equal(run(['recall', '--help']).stdout, recall.stdout);
    const wiki = run(['wiki', 'save', '-h']);
    assert.equal(wiki.status, 0, wiki.stderr);
    assert.match(wiki.stdout, /wiki save.*--proposal-file/);
    for (const topic of [['unknown-command'], ['wiki', 'unknown-subcommand']]) {
      assert.notEqual(run(['help', ...topic]).status, 0);
    }
    const query = run(['recall', '--', '--help']);
    assert.equal(query.status, 0, query.stderr);
    assert.notEqual(query.stdout, recall.stdout);
  });

  // Given：有效库里有两条带标记的合成记录，不使用真实项目数据。
  // When：正常读、筛选、请求帮助，或给出未知、空白和缺值的过滤条件。
  // Then：只有正常读返回对应正文，帮助和非法参数均不输出记忆。
  test(`${entry}: read 帮助和错误过滤不泄露记录`, (t) => {
    const run = fixture(t);
    assert.equal(run(['init', '--no-gitignore']).status, 0);
    for (const marker of ['MARKER-ALPHA', 'MARKER-BETA']) {
      const add = run(['add', '--type', 'fact'], `${marker} 的正文`);
      assert.equal(add.status, 0, add.stderr);
    }
    for (const args of [[], ['--all'], ['--type', 'fact']]) {
      const all = run(['read', ...args]);
      assert.equal(all.status, 0, all.stderr);
      assert.match(all.stdout, /MARKER-ALPHA/);
      assert.match(all.stdout, /MARKER-BETA/);
    }
    const one = run(['read', '--ids', '0001']);
    assert.equal(one.status, 0, one.stderr);
    assert.match(one.stdout, /MARKER-ALPHA/);
    assert.doesNotMatch(one.stdout, /MARKER-BETA/);
    const help = run(['read', '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /read.*--ids/);
    assert.doesNotMatch(help.stdout + help.stderr, /MARKER-/);
    for (const args of [['--bogus'], ['--ids'], ['--ids', ''], ['--ids', '0001,'], ['--tag', ','],
      ['--group', ' '], ['--type', 'bogus'], ['--ids', '--all'], ['--project-root']]) {
      const bad = run(['read', ...args]);
      assert.notEqual(bad.status, 0, args.join(' '));
      assert.doesNotMatch(bad.stdout + bad.stderr, /MARKER-/);
    }
  });
}
