import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const carryCli = fileURLToPath(new URL('../../skills/git-up/scripts/carry.mjs', import.meta.url));
const backCli = fileURLToPath(new URL('../../skills/git-up/scripts/back.mjs', import.meta.url));

/**
 * 建立夹具：本地裸远端 + 主分支 + 功能分支。
 * 远端是本地路径，不经过任何公共网络。
 */
function fixture(t) {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tempRoot, 'git-up-carry-'));
  t.diagnostic(`fixture: ${root}`);
  t.after(() => {
    assert.equal(path.dirname(root), tempRoot);
    assert.match(path.basename(root), /^git-up-carry-/);
    fs.rmSync(root, { recursive: true, maxRetries: 3, retryDelay: 100 });
    assert.equal(fs.existsSync(root), false);
  });

  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, 'empty-config'),
    GIT_TERMINAL_PROMPT: '0',
  });
  const run = (cmd, args, options = {}) => spawnSync(cmd, args, { cwd: options.cwd ?? repo, env, encoding: 'utf8' });
  const git = (...args) => {
    const result = run('git', args);
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
    return result.stdout.trimEnd();
  };
  /** 取未经 trim 的 git 输出，用于比对文件内容本身。 */
  const gitRaw = (...args) => {
    const result = run('git', args);
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
    return result.stdout;
  };
  const write = (name, content) => fs.writeFileSync(path.join(repo, name), content);
  const read = (name) => fs.readFileSync(path.join(repo, name), 'utf8');

  run('git', ['init', '-q', '--bare', '--template=', remote], { cwd: root });
  git('init', '-q', '-b', 'main', '--template=');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('remote', 'add', 'origin', remote);
  write('base.txt', 'base\n');
  git('add', '-A');
  git('commit', '-qm', 'initial');
  git('push', '-q', '--set-upstream', 'origin', 'main');
  git('switch', '-qc', 'feature');

  const carry = (command, opts = []) => {
    const result = run(process.execPath, [carryCli, command, '--cwd', repo, ...opts]);
    const payload = result.stdout.trim() ? JSON.parse(result.stdout) : null;
    return { ...payload, exit: result.status, stderr: result.stderr };
  };
  const back = (action, opts = []) => {
    const result = run(process.execPath, [backCli, action, '--cwd', repo, ...opts]);
    assert.ok(result.stdout, result.stderr);
    return { ...JSON.parse(result.stdout), exit: result.status };
  };
  const manifestFile = path.join(root, 'carry-manifest.json');

  return { root, repo, remote, env, run, git, gitRaw, write, read, carry, back, manifestFile };
}

/** 走完一次「备份 → 功能分支提交 → Back 合回」，返回备份与合并结果。 */
function carried(f, options = {}) {
  const backup = f.carry('backup', ['--manifest', f.manifestFile]);
  assert.equal(backup.ok, true, JSON.stringify(backup));
  f.write('feature.txt', 'feature\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'feature');
  const preview = f.back('inspect');
  const merged = f.back('merge', ['--expected', preview.snapshot]);
  assert.equal(merged.state, 'merged', JSON.stringify(merged));
  return { backup, merged, restore: () => f.carry('restore', [
    '--manifest', f.manifestFile,
    '--backup', backup.backup,
    '--previous-target', merged.targetOid,
    '--merged-head', merged.finalOid,
  ]) };
}

// Given：工作区同时有已暂存新增、仅工作区改动和未跟踪文件。
// When：只读检查。
// Then：三类改动都被识别成可证明原样的类别，忽略文件不出现，指纹为 64 位十六进制。
test('inspect 区分暂存新增、工作区改动与未跟踪', (t) => {
  const { git, write, carry } = fixture(t);
  write('.gitignore', 'ignored.txt\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'ignore');
  write('added.txt', 'added\n');
  git('add', 'added.txt');
  write('base.txt', 'base changed\n');
  write('new.txt', 'new\n');
  write('ignored.txt', 'ignored\n');
  const result = carry('inspect');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.state, 'dirty');
  const kinds = Object.fromEntries(result.changes.map((item) => [item.path, item.kind]));
  assert.equal(kinds['added.txt'], 'staged_add');
  assert.equal(kinds['base.txt'], 'tracked_modified');
  assert.equal(kinds['new.txt'], 'untracked');
  assert.ok(!('ignored.txt' in kinds));
  assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
});

// Given：工作区干净。
// When：只读检查。
// Then：报告 clean，不给携带清单。
test('inspect 在干净工作区报告 clean', (t) => {
  const { carry } = fixture(t);
  const result = carry('inspect');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.state, 'clean');
  assert.deepEqual(result.changes, []);
});

// Given：inspect 之后用户又改了工作区内容。
// When：带旧指纹执行 backup。
// Then：以 snapshot_changed 拒绝，不建恢复点。
test('backup 复核指纹不一致时拒绝', (t) => {
  const { write, carry } = fixture(t);
  write('new.txt', 'first\n');
  const before = carry('inspect');
  write('new.txt', 'second\n');
  const result = carry('backup', ['--expected', before.fingerprint]);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'snapshot_changed');
  assert.equal(carry('inspect').changes.length, 1);
});

// Given：工作区有改动，backup 成功。
// When：执行 backup。
// Then：建立恢复点、工作区清空、清单落盘，忽略文件既不进备份也不被删除。
test('backup 建立恢复点并清空工作区', (t) => {
  const { git, write, read, carry, manifestFile } = fixture(t);
  write('.gitignore', 'ignored.txt\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'ignore');
  write('new.txt', 'new\n');
  write('ignored.txt', 'ignored\n');
  const result = carry('backup', ['--manifest', manifestFile]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.state, 'backed_up');
  assert.match(result.backup, /^[0-9a-f]{40,64}$/);
  assert.equal(git('status', '--porcelain'), '');
  // 忽略文件原地保留，未进备份。
  assert.equal(read('ignored.txt'), 'ignored\n');
  assert.ok(git('stash', 'list', '--format=%H').includes(result.backup));
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  assert.equal(manifest.backup, result.backup);
  assert.ok(manifest.changes.some((item) => item.path === 'new.txt'));
  assert.ok(!manifest.changes.some((item) => item.path === 'ignored.txt'));
});

// Given：备份已完成，Back 已把功能分支合回主分支。
// When：执行 restore。
// Then：暂存层、工作区层与未跟踪文件按原样带回，内容逐字节一致且不新增提交。
test('restore 原样带回三类改动', (t) => {
  const f = fixture(t);
  f.write('added.txt', 'added\n');
  f.git('add', 'added.txt');
  f.write('base.txt', 'base changed\n');
  f.write('new.txt', 'new\n');
  const { backup, merged, restore } = carried(f);

  const result = restore();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.state, 'restored');
  assert.equal(result.backup, backup.backup);
  // 三类改动都在，状态字母与携带前一致。
  assert.deepEqual(
    f.git('status', '--porcelain').split('\n').sort(),
    ['A  added.txt', ' M base.txt', '?? new.txt'].sort(),
  );
  // 内容逐字节一致。
  assert.equal(f.read('added.txt'), 'added\n');
  assert.equal(f.read('base.txt'), 'base changed\n');
  assert.equal(f.read('new.txt'), 'new\n');
  // 暂存层仍指向携带前的内容。
  assert.equal(f.gitRaw('show', ':added.txt'), 'added\n');
  // 没有新增提交。
  assert.equal(f.git('rev-list', '--count', 'main'), '2');
  assert.equal(merged.finalOid, f.git('rev-parse', 'main'));
});

// Given：合并改动了被携带的同一路径。
// When：执行 restore。
// Then：保守停下，报告该路径，保留恢复点。
test('restore 在合并改动同一路径时停下', (t) => {
  const f = fixture(t);
  // 被携带的是工作区里的 base.txt 改动。
  f.write('base.txt', 'carried version\n');
  const backup = f.carry('backup', ['--manifest', f.manifestFile]);
  assert.equal(backup.ok, true, JSON.stringify(backup));
  // 主分支在合并前也改了 base.txt，合并结果因此与携带基线不同。
  f.git('switch', '-q', 'main');
  f.write('base.txt', 'main version\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'main changes base');
  f.git('switch', '-q', 'feature');
  f.write('feature.txt', 'feature\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'feature');
  const preview = f.back('inspect');
  const merged = f.back('merge', ['--expected', preview.snapshot]);
  assert.equal(merged.state, 'merged', JSON.stringify(merged));

  const result = f.carry('restore', [
    '--manifest', f.manifestFile,
    '--backup', backup.backup,
    '--previous-target', merged.targetOid,
    '--merged-head', merged.finalOid,
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'merge_touches_carried_path');
  assert.deepEqual(result.paths, ['base.txt']);
  assert.equal(result.backup, backup.backup);
  // 恢复点仍在，不自动删备份。
  assert.ok(f.git('stash', 'list', '--format=%H').includes(backup.backup));
});

// Given：被携带的未跟踪文件与合并结果里的同名文件撞名。
// When：执行 restore。
// Then：以 untracked_collision 停下，保留恢复点。
test('restore 在未跟踪文件撞名时停下', (t) => {
  const f = fixture(t);
  f.write('collision.txt', 'local\n');
  const backup = f.carry('backup', ['--manifest', f.manifestFile]);
  assert.equal(backup.ok, true, JSON.stringify(backup));
  f.git('switch', '-q', 'main');
  f.write('collision.txt', 'from main\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'main adds collision');
  f.git('switch', '-q', 'feature');
  f.write('feature.txt', 'feature\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'feature');
  const preview = f.back('inspect');
  const merged = f.back('merge', ['--expected', preview.snapshot]);
  assert.equal(merged.state, 'merged', JSON.stringify(merged));

  const result = f.carry('restore', [
    '--manifest', f.manifestFile,
    '--backup', backup.backup,
    '--previous-target', merged.targetOid,
    '--merged-head', merged.finalOid,
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'untracked_collision');
  assert.deepEqual(result.paths, ['collision.txt']);
  assert.equal(result.backup, backup.backup);
});

// Given：index 中有 assume-unchanged 隐藏的路径。
// When：只读检查。
// Then：报告 hidden_index_paths 并停在阻塞态，不允许携带。
test('inspect 拒绝隐藏路径', (t) => {
  const { git, write, carry } = fixture(t);
  write('hidden.txt', 'visible\n');
  git('add', '-A');
  git('commit', '-qm', 'add hidden');
  git('update-index', '--assume-unchanged', 'hidden.txt');
  write('hidden.txt', 'hidden change\n');
  const result = carry('inspect');
  assert.equal(result.ok, false);
  assert.equal(result.state, 'blocked');
  assert.equal(result.reasons[0].reason, 'hidden_index_paths');
  assert.deepEqual(result.reasons[0].paths, ['hidden.txt']);
});

// Given：工作区被标为 assume-unchanged 的路径已隐藏改动。
// When：执行 backup。
// Then：拒绝写入，不建恢复点。
test('backup 在隐藏路径下拒绝写入', (t) => {
  const { git, write, carry } = fixture(t);
  write('hidden.txt', 'visible\n');
  git('add', '-A');
  git('commit', '-qm', 'add hidden');
  git('update-index', '--assume-unchanged', 'hidden.txt');
  write('hidden.txt', 'hidden change\n');
  const result = carry('backup');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'hidden_index_paths');
  assert.equal(git('stash', 'list', '--format=%H'), '');
});

// Given：仓库含子模块且子模块有未提交改动。
// When：只读检查。
// Then：报告 submodule_paths 并停在阻塞态。
test('inspect 拒绝子模块改动', (t) => {
  const f = fixture(t);
  const inner = path.join(f.root, 'inner');
  fs.mkdirSync(inner);
  const innerGit = (...args) => {
    const result = spawnSync('git', args, { cwd: inner, encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
    return result.stdout.trimEnd();
  };
  innerGit('init', '-q', '-b', 'main', '--template=');
  innerGit('config', 'user.name', 'Test User');
  innerGit('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(inner, 'inner.txt'), 'inner\n');
  innerGit('add', '-A');
  innerGit('commit', '-qm', 'inner');
  const addSub = spawnSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub'], { cwd: f.repo, encoding: 'utf8' });
  assert.equal(addSub.status, 0, addSub.stderr);
  f.git('add', '-A');
  f.git('commit', '-qm', 'add submodule');
  fs.writeFileSync(path.join(inner, 'inner.txt'), 'inner changed\n');
  const result = f.carry('inspect');
  assert.equal(result.ok, false);
  assert.equal(result.state, 'blocked');
  assert.ok(result.reasons.some((item) => item.reason === 'submodule_paths'));
});

// Given：工作区里有删除类改动。
// When：只读检查。
// Then：默认拒绝，不把它算成可证明原样的路径。
test('inspect 拒绝删除类改动', (t) => {
  const { git, carry } = fixture(t);
  git('rm', '-q', 'base.txt');
  const result = carry('inspect');
  assert.equal(result.ok, false);
  assert.equal(result.state, 'blocked');
  assert.ok(result.reasons.some((item) => item.reason === 'unsupported_index_state'));
  assert.deepEqual(result.reasons.find((item) => item.reason === 'unsupported_index_state').paths, ['base.txt']);
});

// Given：清单文件缺失。
// When：执行 restore。
// Then：以 manifest_unreadable 停下，不做任何写入。
test('restore 在清单缺失时停下', (t) => {
  const { carry, root } = fixture(t);
  const result = carry('restore', [
    '--manifest', path.join(root, 'missing.json'),
    '--backup', 'deadbeef',
    '--previous-target', 'a'.repeat(40),
    '--merged-head', 'b'.repeat(40),
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'manifest_unreadable');
});
