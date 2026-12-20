import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const cli = fileURLToPath(new URL('../../skills/git-up/scripts/ignore_verify.mjs', import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const ownedSandboxes = new Set();

// 只清理本进程创建的 sandbox；即使用例或初始化失败，也会执行收尾。
after(() => {
  for (const sandbox of ownedSandboxes) {
    assert.equal(path.dirname(sandbox), tempRoot);
    assert.match(path.basename(sandbox), /^git-up-iv-/);
    assert.equal(fs.lstatSync(sandbox).isSymbolicLink(), false);
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

/** 建立隔离仓库：HOME 隔离，全局 git 配置为空，避免读用户全局 excludesFile。 */
function fixture({ globalExcludes } = {}) {
  const temp = fs.mkdtempSync(path.join(tempRoot, 'git-up-iv-'));
  ownedSandboxes.add(temp);
  const repo = path.join(temp, 'repo');
  const home = path.join(temp, 'home');
  for (const dir of [repo, home]) fs.mkdirSync(dir);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, 'empty-gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  });
  const run = (command, args) => spawnSync(command, args, { cwd: repo, env, encoding: 'utf8' });
  const git = (...args) => {
    const result = run('git', args);
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stderr}`);
    return result.stdout;
  };
  git('init', '-q');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.quotePath', 'true');
  git('config', 'core.autocrlf', 'false');
  // 真实的全局 core.excludesFile：写入实际文件并用 git config 设置，不靠隔离为空蒙混。
  // 必须等基线提交之后再启用，否则 git add -A 会因忽略规则而不跟踪该文件。
  let enableGlobalExcludes = () => {};
  if (globalExcludes) {
    const excludesFile = path.join(temp, 'global-excludes');
    fs.writeFileSync(excludesFile, globalExcludes, 'utf8');
    enableGlobalExcludes = () => git('config', 'core.excludesFile', excludesFile);
  }
  const write = (relative, content) => {
    const target = path.join(repo, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  };
  const scan = () => {
    const result = run(process.execPath, [cli, 'scan', '--cwd', repo]);
    assert.equal(result.status, 0, `scan failed\n${result.stdout}\n${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  const apply = (decisions) => {
    const file = path.join(temp, 'decisions.json');
    fs.writeFileSync(file, JSON.stringify(decisions), 'utf8');
    const result = run(process.execPath, [cli, 'apply', '--cwd', repo, '--decisions', file]);
    return { status: result.status, result: result.stdout ? JSON.parse(result.stdout) : null, stderr: result.stderr };
  };
  return { temp, repo, home, git, run, write, scan, apply, enableGlobalExcludes };
}

/** 提交全部当前文件作为基线。 */
function commitAll(git, message) {
  git('add', '-A');
  git('commit', '-qm', message);
}

/** 造一个「已跟踪但被 .gitignore 命中」的文件：先提交，再引入忽略规则。 */
function makeIgnoredTracked(git, write, relative, ignoreRule) {
  write(relative, '内容\n');
  git('add', '--', relative);
  git('commit', '-qm', `add ${relative}`);
  write('.gitignore', `${ignoreRule}\n`);
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');
}

// Given：隔离仓库中已跟踪文件被仓库内 .gitignore 命中，另有 .git/info/exclude 命中的文件。
// When：执行 scan。
// Then：候选只包含 .gitignore 命中的路径，不含 info/exclude 命中的路径。
test('T01：scan 只报告仓库内 .gitignore 命中的已跟踪路径', () => {
  const { repo, git, write, scan } = fixture();
  write('ignored.log', '内容\n');
  write('plain.txt', '内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n');
  write('.git/info/exclude', 'plain.txt\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');

  const result = scan();
  assert.deepEqual(result.candidates.map((item) => item.path), ['ignored.log']);
  assert.equal(result.candidates[0].category, 'normal');
  assert.equal(result.candidates[0].rule_source, '.gitignore');
  assert.equal(result.candidates[0].rule_line, '1');
  assert.equal(result.candidates[0].rule_pattern, '*.log');
});

// Given：隔离仓库设置了真实的全局 core.excludesFile，其中一条规则命中一个已跟踪文件。
// When：执行 scan。
// Then：全局 excludes 命中的文件不进入候选，只有仓库内 .gitignore 命中的文件进入候选。
test('T10：scan 排除真实全局 core.excludesFile 命中的路径', () => {
  const { git, write, scan, enableGlobalExcludes } = fixture({ globalExcludes: 'global-only.txt\n' });
  write('global-only.txt', '内容\n');
  write('repo-only.log', '内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');
  // 基线已建立，再启用真实的全局 excludesFile。
  enableGlobalExcludes();

  // 前置确认：全局 excludes 确实生效，否则本用例测不到排除逻辑。
  const withStandard = git('ls-files', '-i', '-c', '--exclude-standard', '-z');
  assert.ok(withStandard.includes('global-only.txt'), '全局 core.excludesFile 应命中 global-only.txt');

  const result = scan();
  assert.deepEqual(result.candidates.map((item) => item.path), ['repo-only.log']);
});

// Given：隔离仓库中已跟踪文件被根 .gitignore 与子目录 .gitignore 分别命中，另有负规则抵消的文件。
// When：执行 scan。
// Then：候选只含真正被忽略的路径，负规则命中的文件不进入候选。
test('T02：scan 处理子目录 .gitignore 与负规则', () => {
  const { git, write, scan } = fixture();
  write('sub/c.tmp', '内容\n');
  write('keep.log', '内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n!keep.log\n');
  write('sub/.gitignore', '*.tmp\n');
  git('add', '--', '.gitignore', 'sub/.gitignore');
  git('commit', '-qm', 'ignore rules');

  const result = scan();
  assert.deepEqual(result.candidates.map((item) => item.path), ['sub/c.tmp']);
  assert.equal(result.candidates[0].rule_source, 'sub/.gitignore');
});

// Given：隔离仓库中已跟踪文件被 .gitignore 命中，路径含空格、中文与方括号。
// When：执行 scan。
// Then：路径原样返回，中文与方括号不被转义或截断。
test('T03：scan 原样返回空格、中文与方括号路径', () => {
  const { git, write, scan } = fixture();
  write('br[ack]et.log', '内容\n');
  write('dir with space/f.log', '内容\n');
  write('中文目录/中.log', '内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');

  const result = scan();
  const paths = result.candidates.map((item) => item.path).sort();
  assert.deepEqual(paths, ['br[ack]et.log', 'dir with space/f.log', '中文目录/中.log']);
});

// Given：隔离仓库中存在 gitlink（mode 160000），其路径被 .gitignore 命中。
// When：执行 scan。
// Then：gitlink 出现在候选中但分类为 submodule，不会进入执行候选。
test('T04：scan 把 gitlink 标记为 submodule', () => {
  const { repo, git, write, scan } = fixture();
  const inner = path.join(repo, 'submodule');
  fs.mkdirSync(inner);
  const innerEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(repo, '..', 'home', 'empty-gitconfig'),
  };
  spawnSync('git', ['init', '-q'], { cwd: inner, env: innerEnv });
  fs.writeFileSync(path.join(inner, 'f.txt'), '内容\n', 'utf8');
  spawnSync('git', ['-C', inner, 'add', '-A'], { env: innerEnv });
  spawnSync('git', ['-C', inner, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-qm', 'inner'], { env: innerEnv });

  git('add', '-f', '--', 'submodule');
  git('commit', '-qm', 'add submodule');
  write('.gitignore', 'submodule\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');

  const result = scan();
  const item = result.candidates.find((entry) => entry.path === 'submodule');
  assert.ok(item, 'gitlink 应出现在候选中');
  assert.equal(item.category, 'submodule');
  assert.equal(result.summary.submodule, 1);
});

// Given：隔离仓库中已跟踪文件被 .gitignore 命中，用户确认后执行 apply。
// When：执行 apply 取消跟踪。
// Then：索引中删除该路径，工作区文件内容与存在性不变，不产生提交。
test('T05：apply 只改索引，工作区文件保留', () => {
  const { repo, git, write, scan, apply } = fixture();
  write('ignored.log', '内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');
  const headBefore = git('rev-parse', 'HEAD').trim();

  const scanned = scan();
  const result = apply({ normal: scanned.candidates.map((item) => item.path) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.result.summary.untracked, 1);
  assert.deepEqual(git('ls-files', '-z').split('\0').filter(Boolean), ['.gitignore']);
  assert.equal(fs.readFileSync(path.join(repo, 'ignored.log'), 'utf8'), '内容\n');
  assert.equal(git('rev-parse', 'HEAD').trim(), headBefore);
  assert.equal(git('rev-list', '--count', 'HEAD').trim(), '2');
});

// Given：候选路径含方括号，且仓库中另有可被通配匹配到的同名兄弟文件。
// When：执行 apply 取消跟踪。
// Then：只取消字面匹配路径取消跟踪，兄弟文件不受影响，工作区文件均保留。
test('T06：apply 使用 literal pathspec，不误伤通配兄弟文件', () => {
  const { repo, git, write, scan, apply } = fixture();
  write('br[ack]et.log', '内容\n');
  write('brket.log', '内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');

  const scanned = scan();
  assert.deepEqual(scanned.candidates.map((item) => item.path).sort(), ['br[ack]et.log', 'brket.log']);
  const result = apply({ normal: ['br[ack]et.log'] });
  assert.equal(result.status, 0, result.stderr);
  const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
  assert.deepEqual(tracked, ['.gitignore', 'brket.log']);
  assert.equal(fs.existsSync(path.join(repo, 'br[ack]et.log')), true);
  assert.equal(fs.existsSync(path.join(repo, 'brket.log')), true);
});

// Given：候选文件同时有暂存区修改与工作区修改，且暂存内容与 HEAD、工作区三者都不同。
// When：执行 apply 取消跟踪该风险候选。
// Then：结果标记为 forced 且成功，工作区文件内容不变。
test('T07：apply 对三方内容不同的风险候选使用强制取消跟踪', () => {
  const { repo, git, write, scan, apply } = fixture();
  write('risk.log', '原始内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');
  write('risk.log', '暂存内容\n');
  git('add', '--', 'risk.log');
  write('risk.log', '工作区内容\n');

  const scanned = scan();
  const item = scanned.candidates.find((entry) => entry.path === 'risk.log');
  assert.equal(item.category, 'risk');
  assert.equal(item.needs_force, true);
  const result = apply({ risk: ['risk.log'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.result.forced, ['risk.log']);
  assert.equal(fs.readFileSync(path.join(repo, 'risk.log'), 'utf8'), '工作区内容\n');
});

// Given：扫描结果中存在 gitlink 候选，用户没有也不应确认它。
// When：执行 apply。
// Then：gitlink 自动记入 submodule_skipped，不从索引移除。
test('T08：apply 自动跳过 submodule，不取消跟踪', () => {
  const { repo, git, write, scan, apply } = fixture();
  const inner = path.join(repo, 'submodule');
  fs.mkdirSync(inner);
  const innerEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(repo, '..', 'home', 'empty-gitconfig'),
  };
  spawnSync('git', ['init', '-q'], { cwd: inner, env: innerEnv });
  fs.writeFileSync(path.join(inner, 'f.txt'), '内容\n', 'utf8');
  spawnSync('git', ['-C', inner, 'add', '-A'], { env: innerEnv });
  spawnSync('git', ['-C', inner, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-qm', 'inner'], { env: innerEnv });

  git('add', '-f', '--', 'submodule');
  git('commit', '-qm', 'add submodule');
  write('.gitignore', 'submodule\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');

  const scanned = scan();
  assert.equal(scanned.candidates.find((item) => item.path === 'submodule').category, 'submodule');
  const result = apply({});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.result.submodule_skipped, ['submodule']);
  assert.ok(git('ls-files', '-s', '-z').includes('160000'));
});

// Given：apply 的确认清单中包含一个不在扫描候选中的路径。
// When：执行 apply。
// Then：该路径被记入 rejected，不触碰索引，其余已确认路径照常取消跟踪。
test('T09：apply 拒绝不在候选中的路径', () => {
  const { git, write, scan, apply } = fixture();
  write('ignored.log', '内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');
  scan();

  const result = apply({ normal: ['ignored.log', 'missing.log'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.result.rejected, [{ path: 'missing.log', reason: '不在扫描候选中' }]);
  assert.deepEqual(result.result.untracked, ['ignored.log']);
});

// Given：扫描结果中一个风险候选被放进普通候选确认清单，另一个风险候选未被确认。
// When：执行 apply。
// Then：粒度不符的风险候选被 rejected；未确认的风险候选记入 skipped 且索引不变。
test('T11：apply 强制确认粒度，风险候选不得按普通批量确认', () => {
  const { git, write, scan, apply } = fixture();
  write('risk.log', '原始内容\n');
  write('clean.log', '原始内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');
  write('risk.log', '工作区内容\n');

  const scanned = scan();
  assert.equal(scanned.candidates.find((item) => item.path === 'risk.log').category, 'risk');
  assert.equal(scanned.candidates.find((item) => item.path === 'clean.log').category, 'normal');

  const result = apply({ normal: ['risk.log', 'clean.log'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.result.rejected, [{
    path: 'risk.log',
    reason: '确认粒度不符：分类为 risk，不能按 normal 确认',
  }]);
  // 未确认的风险候选算用户跳过。
  assert.deepEqual(result.result.skipped, ['risk.log']);
  assert.deepEqual(result.result.untracked, ['clean.log']);
  // 风险候选仍在索引中。
  assert.ok(git('ls-files', '-z').includes('risk.log'));
});

// Given：一个在 HEAD 中不存在的文件已强制加入索引，随后工作区内容再次变化，且路径被 .gitignore 命中。
// When：扫描并逐文件确认该风险候选后执行 apply。
// Then：扫描标记 needs_force，apply 使用单文件 -f 取消跟踪，工作区内容保持不变。
test('T13：apply 对 HEAD 中不存在的三方差异新文件使用强制取消跟踪', () => {
  const { repo, git, write, scan, apply } = fixture();
  write('.gitignore', '*.log\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');
  write('new-risk.log', '暂存内容\n');
  git('add', '-f', '--', 'new-risk.log');
  write('new-risk.log', '工作区内容\n');

  const scanned = scan();
  const item = scanned.candidates.find((entry) => entry.path === 'new-risk.log');
  assert.equal(item.category, 'risk');
  assert.equal(item.needs_force, true);
  const result = apply({ risk: ['new-risk.log'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.result.forced, ['new-risk.log']);
  assert.equal(git('ls-files', '--error-unmatch', '.gitignore').trim(), '.gitignore');
  const missing = spawnSync('git', ['ls-files', '--error-unmatch', 'new-risk.log'], {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.notEqual(missing.status, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'new-risk.log'), 'utf8'), '工作区内容\n');
});

// Given：扫描结果中一个普通候选未被列入任何确认清单。
// When：执行 apply。
// Then：该候选记入 skipped，不从索引移除，索引零变化。
test('T12：apply 把未确认候选记为跳过，索引零变化', () => {
  const { repo, git, write, scan, apply } = fixture();
  write('a.log', '内容\n');
  write('b.log', '内容\n');
  commitAll(git, 'baseline');
  write('.gitignore', '*.log\n');
  git('add', '--', '.gitignore');
  git('commit', '-qm', 'ignore rule');
  const indexBefore = git('ls-files', '-s', '-z');
  const scanned = scan();

  const result = apply({ normal: ['a.log'] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.result.skipped, ['b.log']);
  assert.deepEqual(result.result.untracked, ['a.log']);
  assert.ok(git('ls-files', '-z').includes('b.log'));
  // b.log 的索引条目与执行前逐字节一致。
  const indexAfter = git('ls-files', '-s', '-z');
  const before = indexBefore.split('\0').filter((line) => line.includes('\tb.log')).join('');
  const after = indexAfter.split('\0').filter((line) => line.includes('\tb.log')).join('');
  assert.equal(after, before);
  assert.equal(fs.existsSync(path.join(repo, 'b.log')), true);
  assert.equal(scanned.summary.normal, 2);
});
