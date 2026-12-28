import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../../skills/git-up/scripts/back.mjs', import.meta.url));
const skill = fileURLToPath(new URL('../../skills/git-up/SKILL.md', import.meta.url));

function fixture(t) {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tempRoot, 'git-up-back-'));
  t.diagnostic(`fixture: ${root}`);
  t.after(() => {
    assert.equal(path.dirname(root), tempRoot);
    assert.match(path.basename(root), /^git-up-back-/);
    assert.equal(fs.lstatSync(root).isSymbolicLink(), false);
    fs.rmSync(root, { recursive: true, maxRetries: 3, retryDelay: 100 });
    assert.equal(fs.existsSync(root), false);
  });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty-config'), GIT_TERMINAL_PROMPT: '0' });
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: repo, env, encoding: 'utf8' });
  const git = (...args) => {
    const result = run('git', args);
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
    return result.stdout.trimEnd();
  };
  const back = (action, opts = []) => {
    const result = run(process.execPath, [cli, action, '--cwd', repo, ...opts]);
    assert.ok(result.stdout, result.stderr);
    return { ...JSON.parse(result.stdout), exit: result.status };
  };
  const write = (name, content) => fs.writeFileSync(path.join(repo, name), content);
  const read = (name) => fs.readFileSync(path.join(repo, name), 'utf8');
  const commit = (subject) => {
    git('add', '-A');
    git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main', '--template=');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  write('base.txt', 'base\n');
  write('note.txt', 'initial\n');
  const base = commit('initial');
  git('switch', '-qc', 'feature');
  return { git, back, write, read, commit, base, root };
}

// Given：已提交功能分支后工作区干净，主分支未前移。
// When：读取快照并运行 back 合并。
// Then：主分支快进，功能分支保留，主分支提醒静默，重跑不切换。
test('干净工作区快进并保留功能分支', (t) => {
  const { git, back, write, commit } = fixture(t);
  write('new.txt', 'feature\n');
  const feature = commit('feature');
  git('config', 'merge.ff', 'false');
  assert.equal(back('branch').notice, 'not_main');
  const preview = back('inspect');
  assert.equal(preview.mergeType, 'fast_forward');
  const result = back('merge', ['--expected', preview.snapshot]);
  assert.equal(result.state, 'merged', JSON.stringify(result));
  assert.equal(git('branch', '--show-current'), 'main');
  assert.equal(git('rev-parse', 'main'), feature);
  assert.equal(git('rev-parse', 'feature'), feature);
  assert.equal(back('branch').notice, null);
  assert.equal(back('inspect').state, 'already_main');
});

// Given：本地同时有 main 和 master，且允许设置显式主分支。
// When：依次检查默认规则、本地 origin/HEAD、项目配置和用户选定目标。
// Then：歧义先询问，明确线索按指定优先级生效，配置无效时不静默降级。
test('主分支识别、歧义和选择', (t) => {
  const { git, back, base } = fixture(t);
  git('branch', 'master');
  assert.equal(back('branch').notice, 'unknown_main');
  assert.equal(back('inspect').state, 'target_required');
  assert.equal(back('inspect', ['--target', 'master']).target.name, 'master');
  git('update-ref', 'refs/remotes/origin/main', base);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  assert.deepEqual(back('branch').target, { name: 'main', source: 'origin/HEAD' });
  git('config', 'git-up.mainBranch', 'master');
  assert.deepEqual(back('branch').target, { name: 'master', source: 'config' });
  git('config', 'git-up.mainBranch', 'missing');
  assert.equal(back('inspect').state, 'target_required');
});

// Given：功能分支的提交已全部合入 main。
// When：请求 back。
// Then：只切换到 main，不额外创建提交。
test('已合入时只切换', (t) => {
  const { git, back, base } = fixture(t);
  const preview = back('inspect');
  assert.equal(preview.mergeType, 'already_merged');
  const result = back('merge', ['--expected', preview.snapshot]);
  assert.equal(result.state, 'merged', JSON.stringify(result));
  assert.equal(git('branch', '--show-current'), 'main');
  assert.equal(result.finalOid, base);
});

// Given：主分支与功能分支各有不冲突的提交，本地配置只允许快进。
// When：使用 back 的已确认快照合并。
// Then：由 back 明确的策略生成含两个父提交的 merge commit。
test('分叉时创建 merge commit', (t) => {
  const { git, back, write, commit } = fixture(t);
  write('feature.txt', 'feature\n');
  const feature = commit('feature');
  git('switch', '-q', 'main');
  write('main.txt', 'main\n');
  const main = commit('main');
  git('switch', '-q', 'feature');
  git('config', 'merge.ff', 'only');
  const preview = back('inspect');
  assert.equal(preview.mergeType, 'merge_commit', JSON.stringify(preview));
  const result = back('merge', ['--expected', preview.snapshot]);
  assert.equal(result.state, 'merged', JSON.stringify(result));
  assert.equal(git('show', '-s', '--format=%P'), `${main} ${feature}`);
});

// Given：两个分支修改同一行且不能合并。
// When：先预检，再尝试提交预检快照给合并子命令。
// Then：预检报冲突文件，合并拒绝，分支、状态和内容均不变。
test('切换前预判冲突', (t) => {
  const { git, back, write, read, commit } = fixture(t);
  write('base.txt', 'feature\n');
  commit('feature');
  git('switch', '-q', 'main');
  write('base.txt', 'main\n');
  commit('main');
  git('switch', '-q', 'feature');
  const preview = back('inspect');
  assert.equal(preview.state, 'conflict', JSON.stringify(preview));
  assert.deepEqual(preview.paths, ['base.txt']);
  assert.equal(back('merge', ['--expected', preview.snapshot]).exit, 1);
  assert.equal(git('branch', '--show-current'), 'feature');
  assert.equal(git('status', '--short'), '');
  assert.equal(read('base.txt'), 'feature\n');
});

// Given：曾检查过干净状态，随后新增或修改内容但 Git 状态字母不再变化。
// When：复用旧快照或比较连续两次未提交内容的快照。
// Then：脏工作区不可执行合并，文件内容变化会使快照失效。
test('快照包含实际内容并拒绝脏工作区', (t) => {
  const { git, back, write } = fixture(t);
  const ready = back('inspect');
  write('base.txt', 'one\n');
  const first = back('inspect');
  assert.equal(first.state, 'dirty');
  write('base.txt', 'two\n');
  const second = back('inspect');
  assert.deepEqual(first.changes, second.changes);
  assert.notEqual(first.snapshot, second.snapshot);
  assert.equal(back('merge', ['--expected', ready.snapshot]).exit, 1);
  assert.equal(git('branch', '--show-current'), 'feature');
});

// Given：用户确认提交功能文件、带回有已暂存和未暂存两层的改动，并将未跟踪文件另存。
// When：依参考文档重建三个组、合并、带回忽略组，随后按显式选择恢复另存组。
// Then：合并只含选中的提交，忽略组保持暂存状态，另存组在选择前不出现在主分支。
test('混合处置隔离提交、忽略与手选 stash', (t) => {
  const { git, back, write, read } = fixture(t);
  const oid = () => git('rev-parse', 'refs/stash');
  const stash = (name) => { git('stash', 'push', '--include-untracked', '-m', name); return oid(); };
  const restoreTracked = (backup, name) => {
    git('restore', `--source=${backup}`, '--staged', '--worktree', '--', `:(literal)${name}`);
    git('restore', `--source=${backup}^2`, '--staged', '--', `:(literal)${name}`);
  };
  write('base.txt', 'function\n');
  write('note.txt', 'staged\n');
  git('add', '--', 'note.txt');
  write('note.txt', 'unstaged\n');
  write('调试 [x].txt', 'debug\n');
  const starting = back('inspect');
  assert.deepEqual(starting.changes, [
    { path: 'base.txt', index: ' ', worktree: 'M' },
    { path: 'note.txt', index: 'M', worktree: 'M' },
    { path: '调试 [x].txt', index: '?', worktree: '?' },
  ]);
  const backup = stash('back initial backup');
  restoreTracked(backup, 'base.txt');
  git('add', '-A', '--', ':(literal)base.txt');
  git('commit', '-qm', 'include selected file');
  assert.equal(git('show', '--format=', '--name-only', 'HEAD').trim(), 'base.txt');
  restoreTracked(backup, 'note.txt');
  const ignored = stash('back ignore group');
  git('restore', `--source=${backup}^3`, '--worktree', '--', ':(literal)调试 [x].txt');
  const held = stash('back user stash');
  const decision = back('inspect');
  assert.equal(decision.state, 'ready');
  assert.equal(back('merge', ['--expected', decision.snapshot]).state, 'merged');
  git('stash', 'apply', '--index', ignored);
  assert.equal(git('status', '--short'), 'MM note.txt');
  assert.equal(git('show', ':note.txt'), 'staged');
  assert.equal(read('note.txt'), 'unstaged\n');
  assert.equal(git('show', 'HEAD:note.txt'), 'initial');
  assert.throws(() => read('调试 [x].txt'), { code: 'ENOENT' });
  git('stash', 'apply', '--index', held);
  assert.equal(read('调试 [x].txt'), 'debug\n');
  assert.equal(git('show', ':note.txt'), 'staged');
  assert.equal(git('stash', 'list', '--format=%H').split(/\r?\n/).length, 3);
});

// Given：功能分支有旧检查快照，但目标分支随后新增提交。
// When：用旧快照请求合并。
// Then：拒绝并留在原分支，不合入任何提交。
test('ref 移动时不消费旧快照', (t) => {
  const { git, back, write, commit } = fixture(t);
  const preview = back('inspect');
  git('switch', '-q', 'main');
  write('main.txt', 'new target\n');
  commit('move main');
  git('switch', '-q', 'feature');
  assert.equal(back('merge', ['--expected', preview.snapshot]).reason, 'snapshot_changed');
  assert.equal(git('branch', '--show-current'), 'feature');
});

// Given：切回主分支会覆盖功能分支上被 Git-ignore 的文件。
// When：使用干净状态快照尝试 back。
// Then：切换被 Git 拒绝，忽略文件保留原字节。
test('保护会被覆盖的 Git-ignore 文件', (t) => {
  const { git, back, write, read, commit } = fixture(t);
  write('.gitignore', 'local.txt\n');
  commit('ignore local file');
  git('switch', '-q', 'main');
  write('local.txt', 'tracked on main\n');
  commit('track local file');
  git('switch', '-q', 'feature');
  write('local.txt', 'local ignored data\n');
  const preview = back('inspect');
  assert.equal(preview.state, 'ready');
  const result = back('merge', ['--expected', preview.snapshot]);
  assert.equal(result.state, 'interrupted');
  assert.equal(git('branch', '--show-current'), 'feature');
  assert.equal(read('local.txt'), 'local ignored data\n');
});

// Given：文件被标为 assume-unchanged，普通 status 隐藏了未提交内容。
// When：预检 back。
// Then：报告路径并停在功能分支，不把隐藏改动当作干净状态。
test('检查 index 中被隐藏的路径', (t) => {
  const { git, back, write } = fixture(t);
  git('update-index', '--assume-unchanged', 'note.txt');
  write('note.txt', 'hidden work\n');
  assert.equal(git('status', '--short'), '');
  const result = back('inspect');
  assert.equal(result.reason, 'hidden_index_paths');
  assert.deepEqual(result.paths, ['note.txt']);
  assert.equal(git('branch', '--show-current'), 'feature');
});

// Given：本地分支提醒和 back 由同一个 Skill 路由声明。
// When：读取模式路由与技能参数提示。
// Then：-p/-c 提醒不打断流程，-b 指向独立参考。
test('技能文档声明独立模式和非阻断提醒', () => {
  const contents = fs.readFileSync(skill, 'utf8');
  assert.match(contents, /argument-hint:[^\r\n]*\[-b\|--back\]/);
  // 提醒只陈述事实且明确不打断流程；措辞允许「先告知…」或「告知…这两项事实」。
  assert.match(contents, /back\.mjs branch[^\r\n]*告知[^\r\n]*然后继续/);
  assert.match(contents, /`-b` \/ `--back` 是独立模式[^\r\n]*references\/back\.md/);
});
