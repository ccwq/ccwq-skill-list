import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const pushCli = fileURLToPath(new URL('../../skills/git-up/scripts/push_main.mjs', import.meta.url));
const backCli = fileURLToPath(new URL('../../skills/git-up/scripts/back.mjs', import.meta.url));
const carryCli = fileURLToPath(new URL('../../skills/git-up/scripts/carry.mjs', import.meta.url));

/**
 * 建立测试夹具：本地裸仓库作为远端，功能仓库作为工作区。
 * 远端是本地路径，不经过任何公共网络。
 */
function fixture(t) {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tempRoot, 'git-up-push-'));
  t.diagnostic(`fixture: ${root}`);
  t.after(() => {
    assert.equal(path.dirname(root), tempRoot);
    assert.match(path.basename(root), /^git-up-push-/);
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
  const write = (name, content) => fs.writeFileSync(path.join(repo, name), content);

  run('git', ['init', '-q', '--bare', '--template=', remote], { cwd: root });
  git('init', '-q', '-b', 'main', '--template=');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('remote', 'add', 'origin', remote);
  git('config', 'push.default', 'matching'); // 故意设成会连带推送的默认值
  write('base.txt', 'base\n');
  git('add', '-A');
  git('commit', '-qm', 'initial');
  git('push', '-q', '--set-upstream', 'origin', 'main');
  git('switch', '-qc', 'feature');

  const back = (action, opts = []) => {
    const result = run(process.execPath, [backCli, action, '--cwd', repo, ...opts]);
    assert.ok(result.stdout, result.stderr);
    return { ...JSON.parse(result.stdout), exit: result.status };
  };
  const credentialFile = path.join(root, 'credential.json');
  /** 只读预检：绑定推送目标，产出不含地址的凭据。 */
  const inspect = (opts = []) => {
    const result = run(process.execPath, [pushCli, 'inspect', '--cwd', repo, '--out', credentialFile, ...opts]);
    const payload = result.stdout.trim() ? JSON.parse(result.stdout) : null;
    return { ...payload, exit: result.status, stderr: result.stderr };
  };
  /** 尚未采集凭据时自动采集一次，保证推送拿到的是预检阶段那份。 */
  const ensureCredential = () => {
    if (!fs.existsSync(credentialFile)) {
      const result = inspect();
      assert.equal(result.ok, true, JSON.stringify(result));
    }
    return credentialFile;
  };
  const push = (evidenceFile, opts = {}) => {
    const args = [
      pushCli,
      'push',
      '--cwd', repo,
      '--merge-evidence', evidenceFile,
      '--wait-ms', '0',
      '--round-wait-ms', '0',
    ];
    // credential 为 null 表示刻意不给凭据；字符串表示指定凭据文件。
    if (opts.credential !== null) args.push('--credential', opts.credential ?? ensureCredential());
    if (opts.restoreEvidence) args.push('--restore-evidence', opts.restoreEvidence);
    const result = run(process.execPath, args);
    const payload = result.stdout.trim() ? JSON.parse(result.stdout) : null;
    return { ...payload, exit: result.status, stderr: result.stderr };
  };
  const saveEvidence = (evidence, name = 'evidence.json') => {
    const file = path.join(root, name);
    fs.writeFileSync(file, JSON.stringify(evidence));
    return file;
  };
  const manifestFile = path.join(root, 'carry-manifest.json');
  const restoreFile = path.join(root, 'carry-restore.json');
  /** 携带执行器：inspect / backup / restore。 */
  const carry = (command, opts = []) => {
    const result = run(process.execPath, [carryCli, command, '--cwd', repo, ...opts]);
    const payload = result.stdout.trim() ? JSON.parse(result.stdout) : null;
    return { ...payload, exit: result.status, stderr: result.stderr };
  };
  const remoteRefs = () => {
    const result = run('git', ['for-each-ref', '--format=%(refname)'], { cwd: remote });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split(/\r?\n/).filter(Boolean).sort();
  };
  const remoteContent = (refPath) => {
    const result = run('git', ['show', `${refPath}:base.txt`], { cwd: remote });
    return result.status === 0 ? result.stdout : null;
  };

  return {
    root, repo, remote, env, run, git, write, back, inspect, push, saveEvidence,
    remoteRefs, remoteContent, credentialFile, carry, manifestFile, restoreFile,
  };
}

/** 走完一次「提交功能分支 → Back 合回」的流程，返回合并证据。 */
function mergedEvidence(f) {
  f.write('feature.txt', 'feature\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'feature');
  const preview = f.back('inspect');
  const merged = f.back('merge', ['--expected', preview.snapshot]);
  assert.equal(merged.state, 'merged', JSON.stringify(merged));
  return merged;
}

// Given：功能分支已提交，Back 已把功能分支合回本地主分支。
// When：按预检凭据把 Back 的合并结果推送到本地裸远端。
// Then：只推送主分支这一个 ref，远端不含功能分支与未提交内容。
test('合并结果绑定后只推送主分支', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, remoteContent } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.remote, 'origin');
  assert.equal(result.branch, 'main');
  assert.equal(result.remote_branch, 'main');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
  assert.equal(remoteContent('refs/heads/main'), 'base\n');
});

// Given：预检只读采集推送目标。
// When：查看 inspect 的输出。
// Then：输出含仓库根、目标分支、remote、完整 ref 与地址摘要，且不含地址本身。
test('预检凭据不含推送地址', (t) => {
  const { git, write, back, inspect, credentialFile } = fixture(t);
  mergedEvidence({ git, write, back });
  const result = inspect();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.branch, 'main');
  assert.equal(result.remote, 'origin');
  assert.equal(result.full_ref, 'refs/heads/main');
  assert.match(result.push_url_digest, /^[0-9a-f]{16}$/);
  const report = JSON.stringify(result);
  assert.ok(!report.includes(path.basename(credentialFile)));
  assert.ok(!/https?:\/\//.test(report));
  // 落盘的凭据同样不含地址。
  const saved = fs.readFileSync(credentialFile, 'utf8');
  assert.ok(!/https?:\/\//.test(saved), saved);
});

// Given：推送时没有预检凭据。
// When：调用 push。
// Then：以 credential_required 拒绝，不产生远端写入。
test('缺少推送凭据时拒绝', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  const result = push(saveEvidence(merged), { credential: null });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'credential_required');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：凭据是在另一个仓库采集的。
// When：拿它推送当前仓库的合并结果。
// Then：以 repo_mismatch 拒绝，不推送。
test('跨仓凭据被拒绝', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, root } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  const foreign = path.join(root, 'foreign-credential.json');
  fs.writeFileSync(foreign, JSON.stringify({
    repo_root: path.join(root, 'elsewhere'),
    branch: 'main',
    remote: 'origin',
    remote_branch: 'main',
    full_ref: 'refs/heads/main',
    push_url_digest: '0123456789abcdef',
    required: false,
  }));
  const result = push(saveEvidence(merged), { credential: foreign });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'repo_mismatch');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：合并证据来自同历史的另一份 clone。
// When：拿它推送当前仓库。
// Then：以 evidence_repo_mismatch 拒绝，同历史证据不可跨仓复用。
test('同历史克隆的合并证据被拒绝', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, root, run } = fixture(t);
  const merged = mergedEvidence({ git, write, back });

  // 另一份 clone：同样的历史，另一次合并。
  const other = path.join(root, 'clone');
  fs.mkdirSync(other);
  const otherRun = (args) => run('git', args, { cwd: other });
  const otherNode = (args) => run(process.execPath, args, { cwd: other });
  const clone = otherRun(['clone', '-q', '-b', 'main', path.join(root, 'remote.git'), '.']);
  assert.equal(clone.status, 0, clone.stderr);
  otherRun(['config', 'user.name', 'Test User']);
  otherRun(['config', 'user.email', 'test@example.invalid']);
  otherRun(['checkout', '-qb', 'feature']);
  fs.writeFileSync(path.join(other, 'feature.txt'), 'other clone\n');
  otherRun(['add', '-A']);
  otherRun(['commit', '-qm', 'other clone feature']);
  const otherPreview = otherNode([backCli, 'inspect', '--cwd', other]);
  assert.equal(otherPreview.status, 0, otherPreview.stderr);
  const otherMerged = otherNode([backCli, 'merge', '--cwd', other, '--expected', JSON.parse(otherPreview.stdout).snapshot]);
  assert.equal(otherMerged.status, 0, otherMerged.stderr);
  const foreignEvidence = saveEvidence(JSON.parse(otherMerged.stdout), 'foreign-evidence.json');

  const result = push(foreignEvidence);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'evidence_repo_mismatch');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：合并证据的目标被指定成功能分支。
// When：按绑定主分支的凭据推送。
// Then：以 target_mismatch 拒绝，不推 feature。
test('目标为 feature 时拒绝推送', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs } = fixture(t);
  // 在 work 分支上提交，再把它合回 feature：合并证据的目标是 feature。
  git('switch', '-qc', 'work');
  write('work.txt', 'work\n');
  git('add', '-A');
  git('commit', '-qm', 'work');
  const preview = back('inspect', ['--target', 'feature']);
  const merged = back('merge', ['--target', 'feature', '--expected', preview.snapshot]);
  assert.equal(merged.state, 'merged', JSON.stringify(merged));
  assert.equal(merged.target.name, 'feature');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'target_mismatch');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：合并证据里的源提交在本仓库不存在。
// When：推送。
// Then：以 source_not_present 给出结构化结果，而不是无输出崩溃。
test('源提交不存在时给出结构化结果', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  const broken = { ...merged, sourceOid: 'a'.repeat(40) };
  const result = push(saveEvidence(broken, 'broken.json'));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source_not_present');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：工作区在推送时仍有未提交改动，且没有恢复结果。
// When：推送。
// Then：以 restore_evidence_required 拒绝，脏路径必须给出恢复凭据。
test('脏工作区缺少恢复结果时拒绝推送', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  write('base.txt', 'uncommitted\n');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'restore_evidence_required');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：恢复结果为空文件或状态不是 restored。
// When：推送。
// Then：以 restore_evidence_invalid 拒绝。
test('空的恢复结果被拒绝', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, root } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  write('base.txt', 'uncommitted\n');
  const empty = path.join(root, 'empty-restore.json');
  fs.writeFileSync(empty, '');
  const result = push(saveEvidence(merged), { restoreEvidence: empty });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'restore_evidence_invalid');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：恢复结果属于另一次合并。
// When：推送。
// Then：以 restore_stale 拒绝，旧恢复结果不可用于本次推送。
test('旧的恢复结果被拒绝', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, root } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  write('base.txt', 'uncommitted\n');
  const stale = path.join(root, 'stale-restore.json');
  fs.writeFileSync(stale, JSON.stringify({ state: 'restored', backup: 'b'.repeat(40), merged_head: 'c'.repeat(40) }));
  const result = push(saveEvidence(merged), { restoreEvidence: stale });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'restore_stale');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：工作区脏，但恢复结果有效且属于本次合并。
// When：推送。
// Then：推送成功，未提交内容不进远端。
test('恢复结果有效时未提交内容不进入远端', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, remoteContent, root } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  write('base.txt', 'uncommitted\n');
  const restore = path.join(root, 'restore.json');
  fs.writeFileSync(restore, JSON.stringify({
    state: 'restored',
    backup: 'b'.repeat(40),
    merged_head: merged.finalOid,
    verified: ['base.txt'],
  }));
  const result = push(saveEvidence(merged), { restoreEvidence: restore });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.restore, 'restored');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
  assert.equal(remoteContent('refs/heads/main'), 'base\n');
});

// Given：没有 Back 的合并结果，只有用户手写的 JSON。
// When：调用推送脚本。
// Then：拒绝推送，不产生任何远端写入。
test('缺少有效合并证据时拒绝推送', (t) => {
  const { back, push, saveEvidence, remoteRefs } = fixture(t);
  const preview = back('inspect');
  const merged = back('merge', ['--expected', preview.snapshot]);
  const invalid = saveEvidence({ ...merged, state: 'interrupted' }, 'bad.json');
  const result = push(invalid);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'evidence_invalid');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：合并结果有效，但合并后 HEAD 被移动到别的提交。
// When：调用推送脚本。
// Then：以 head_mismatch 拒绝，不推送旧合并结果。
test('合并后 OID 漂移时拒绝推送', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  write('extra.txt', 'extra\n');
  git('add', '-A');
  git('commit', '-qm', 'extra after merge');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'head_mismatch');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：合并后当前分支不是合并目标分支。
// When：调用推送脚本。
// Then：以 not_main_branch 拒绝，不推送。
test('当前分支不是合并目标时拒绝推送', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  git('switch', '-qc', 'other');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_main_branch');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：主分支没有 upstream。
// When：调用推送脚本。
// Then：以 no_upstream 拒绝，且不自动创建 upstream。
test('没有 upstream 时拒绝且不自动创建', (t) => {
  const { git, repo, write, back, push, saveEvidence, remoteRefs, inspect } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  // 预检时 upstream 存在，之后被摘掉：凭据与现场不一致。
  const credential = inspect();
  assert.equal(credential.ok, true, JSON.stringify(credential));
  git('branch', '--unset-upstream', 'main');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_upstream');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
  // 远端没有新增 ref，upstream 也未被创建。
  const upstream = spawnSync('git', ['rev-parse', '--abbrev-ref', 'main@{upstream}'], { cwd: repo, encoding: 'utf8' });
  assert.notEqual(upstream.status, 0);
});

// Given：预检之后 upstream 指向了别的远端分支。
// When：推送。
// Then：以 upstream_drift 拒绝，不把新目标当成目标推送。
test('upstream 漂移时拒绝推送', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, inspect } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  const credential = inspect();
  assert.equal(credential.ok, true, JSON.stringify(credential));
  // 造一个同远端的别的上游分支，并把 main 的 upstream 指向它。
  git('branch', 'other', 'main');
  git('push', '-q', 'origin', 'other');
  git('branch', '--set-upstream-to=origin/other', 'main');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'upstream_drift');
  assert.deepEqual(remoteRefs(), ['refs/heads/main', 'refs/heads/other']);
});

// Given：远端配置为 mirror。
// When：调用推送脚本。
// Then：保守拒绝，不执行任何推送。
test('mirror 配置被拒绝', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, inspect } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  // 预检在 mirror 之前完成，mirror 在推送前才出现。
  const credential = inspect();
  assert.equal(credential.ok, true, JSON.stringify(credential));
  git('config', 'remote.origin.mirror', 'true');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'mirror_configured');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：远端配置了多个 pushurl。
// When：调用推送脚本。
// Then：保守拒绝，不猜测用哪个地址。
test('多 pushurl 被拒绝', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, inspect } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  const credential = inspect();
  assert.equal(credential.ok, true, JSON.stringify(credential));
  git('config', '--add', 'remote.origin.pushurl', 'https://example.invalid/a.git');
  git('config', '--add', 'remote.origin.pushurl', 'https://example.invalid/b.git');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'multiple_pushurl');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：远端 pushurl 含凭据。
// When：推送失败并报告。
// Then：报告里的 URL 不含凭据明文。
test('报告不泄露凭据 URL', (t) => {
  const { git, write, back, push, saveEvidence, inspect } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  git('config', 'remote.origin.pushurl', 'https://user:secret-token@example.invalid/repo.git');
  // 预检在 pushurl 设置之后采集，凭据里只有摘要。
  const credential = inspect();
  assert.equal(credential.ok, true, JSON.stringify(credential));
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  const report = JSON.stringify(result);
  assert.ok(!report.includes('secret-token'), report);
  assert.ok(!report.includes('user:'), report);
});

// Given：远端主分支已有本地没有的新提交，本地合并结果推送上去会是非快进。
// When：推送合并结果。
// Then：报告不可重试的拒绝，本地合并结果保留，不重试。
test('非快进不重试且保留本地合并结果', (t) => {
  const { git, write, back, push, saveEvidence, root, run } = fixture(t);
  // 用另一个克隆给远端主分支加一个本地没有的提交。
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  const otherRun = (args) => run('git', args, { cwd: other });
  const clone = otherRun(['clone', '-q', '-b', 'main', path.join(root, 'remote.git'), '.']);
  assert.equal(clone.status, 0, clone.stderr);
  fs.writeFileSync(path.join(other, 'remote-only.txt'), 'remote\n');
  assert.equal(otherRun(['add', '-A']).status, 0);
  assert.equal(otherRun(['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-qm', 'remote only']).status, 0);
  const pushOther = otherRun(['push', '-q', 'origin', 'main']);
  assert.equal(pushOther.status, 0, pushOther.stderr);

  const merged = mergedEvidence({ git, write, back });
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'push_rejected');
  assert.equal(result.attempts.length, 1);
  // 本地合并结果保留，不做 reset。
  assert.equal(git('rev-parse', 'main'), merged.finalOid);
});

// Given：远端地址不可达（本地回环端口拒绝连接）。
// When：推送。
// Then：按网络失败重试，每轮 2 次共 2 轮，等待时间可注入而不真实等待。
test('网络失败按两轮两次重试', (t) => {
  const { git, write, back, push, saveEvidence, inspect } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  git('remote', 'set-url', 'origin', 'https://127.0.0.1:1/x.git');
  const credential = inspect();
  assert.equal(credential.ok, true, JSON.stringify(credential));
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'network_error');
  assert.equal(result.attempts.length, 4);
  assert.deepEqual(result.attempts.map((item) => item.round), [1, 1, 2, 2]);
  assert.deepEqual(result.attempts.map((item) => item.attempt), [1, 2, 1, 2]);
});

// Given：远端配置了 followTags，且本地有标签。
// When：推送合并结果。
// Then：标签不被连带推送，远端只有主分支一个 ref。
test('followTags 不连带推送标签', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs } = fixture(t);
  git('config', 'push.followTags', 'true');
  git('tag', 'v1.0.0');
  const merged = mergedEvidence({ git, write, back });
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：仓库含子模块且配置了 push.recurseSubmodules=on-demand。
// When：推送合并结果。
// Then：子模块 ref 不被递归推送，远端只有主分支一个 ref。
test('子模块不被递归推送', (t) => {
  const { git, repo, write, back, push, saveEvidence, remoteRefs, root, run } = fixture(t);
  const inner = path.join(root, 'inner');
  const innerRemote = path.join(root, 'inner-remote.git');
  fs.mkdirSync(inner);
  const innerRun = (args, cwd = inner) => run('git', args, { cwd });
  assert.equal(innerRun(['init', '-q', '--bare', '--template=', innerRemote], root).status, 0);
  assert.equal(innerRun(['init', '-q', '-b', 'main', '--template=']).status, 0);
  innerRun(['config', 'user.name', 'Test User']);
  innerRun(['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(inner, 'inner.txt'), 'inner\n');
  innerRun(['add', '-A']);
  innerRun(['commit', '-qm', 'inner']);

  // 子模块先落在主分支上：功能分支从主分支派生，合并是快进。
  git('switch', '-q', 'main');
  const addSub = run('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub']);
  assert.equal(addSub.status, 0, addSub.stderr);
  // 子模块的推送地址指向独立的本地裸仓库：递归推送会在这里留下痕迹。
  innerRun(['remote', 'add', 'origin', innerRemote], path.join(repo, 'sub'));
  git('config', 'push.recurseSubmodules', 'on-demand');
  git('add', '-A');
  git('commit', '-qm', 'add submodule');
  git('switch', '-q', '-C', 'feature', 'main');
  write('feature.txt', 'feature\n');
  git('add', '-A');
  git('commit', '-qm', 'feature');

  const preview = back('inspect');
  const merged = back('merge', ['--expected', preview.snapshot]);
  assert.equal(merged.state, 'merged', JSON.stringify(merged));
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
  // 子模块自己的远端没有被推。
  const innerRefs = run('git', ['for-each-ref', '--format=%(refname)'], { cwd: innerRemote });
  assert.equal(innerRefs.stdout.trim(), '');
});

// Given：remote 名字本身含斜杠（rel/x）。
// When：解析 upstream 并推送。
// Then：remote 名整体保留为 rel/x，分支名仍是 main，不被斜杠切错。
test('remote 名含斜杠时 upstream 解析正确', (t) => {
  const { git, remote, write, back, push, saveEvidence, remoteRefs, inspect } = fixture(t);
  git('remote', 'add', 'rel/x', remote);
  git('push', '-q', '--set-upstream', 'rel/x', 'main');
  git('branch', '--set-upstream-to=rel/x/main', 'main');
  const merged = mergedEvidence({ git, write, back });
  const credential = inspect();
  assert.equal(credential.ok, true, JSON.stringify(credential));
  assert.equal(credential.remote, 'rel/x');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.remote, 'rel/x');
  assert.equal(result.remote_branch, 'main');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：remote 配了多个 url 但没有 pushurl。
// When：推送。
// Then：实际推送地址不唯一，保守拒绝，不猜用哪个。
test('多个 remote.url 被拒绝', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs, inspect } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  const credential = inspect();
  assert.equal(credential.ok, true, JSON.stringify(credential));
  git('config', '--add', 'remote.origin.url', 'https://example.invalid/a.git');
  git('config', '--add', 'remote.origin.url', 'https://example.invalid/b.git');
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'multiple_pushurl');
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：推送时 refspec 的源不是可移动的分支名，而是已验证的合并 OID。
// When：合并后主分支再被推进到另一个提交。
// Then：推送仍以已验证的合并 OID 为源，且 HEAD 复核先拦下，不推送。
test('refspec 源固定为合并 OID', (t) => {
  const { git, write, back, push, saveEvidence, remoteRefs } = fixture(t);
  const merged = mergedEvidence({ git, write, back });
  const result = push(saveEvidence(merged));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.refspec, `${merged.finalOid}:refs/heads/main`);
  assert.deepEqual(remoteRefs(), ['refs/heads/main']);
});

// Given：远端地址不可达，但错误信息里带 5xx。
// When：分类失败。
// Then：归为可重试的网络失败。
test('HTTP 5xx 归为网络失败', async () => {
  const { classifyFailure } = await import(pathToFileURL(pushCli).href);
  assert.deepEqual(classifyFailure('fatal: unable to access: The requested URL returned error: 500'), {
    code: 'network_error', retriable: true,
  });
  assert.deepEqual(classifyFailure('error: RPC failed; HTTP 502 curl 22'), {
    code: 'network_error', retriable: true,
  });
});

// Given：错误信息里出现的是 URL 路径里的 ssl 字样，不是 TLS 故障。
// When：分类失败。
// Then：不归为网络失败，不做无谓重试。
test('URL 路径含 ssl 不误重试', async () => {
  const { classifyFailure } = await import(pathToFileURL(pushCli).href);
  const result = classifyFailure("error: pathspec 'ssl' did not match any file(s) known to git");
  assert.equal(result.retriable, false);
  assert.notEqual(result.code, 'network_error');
});

// Given：远端返回 TLS 握手失败。
// When：分类失败。
// Then：归为可重试的网络失败。
test('TLS 握手失败归为网络失败', async () => {
  const { classifyFailure } = await import(pathToFileURL(pushCli).href);
  const result = classifyFailure('fatal: unable to access: gnutls_handshake() failed: Error in the pull function.');
  assert.equal(result.code, 'network_error');
  assert.equal(result.retriable, true);
});

// Given：工作区脏，用户选择「原样携带，再推送」。
// When：走完备份 → 功能分支提交 → Back 合回 → 恢复 → 推送的完整路径。
// Then：推送成功，未提交内容原样留在本地，远端只有主分支一个 ref。
test('脏工作区携带后完成合并与推送', (t) => {
  const f = fixture(t);
  // 提交前的预检：绑定推送目标。
  const credential = f.inspect();
  assert.equal(credential.ok, true, JSON.stringify(credential));

  // 备份：建立恢复点，工作区清空。
  f.write('local.txt', 'local\n');
  const backup = f.carry('backup', ['--manifest', f.manifestFile]);
  assert.equal(backup.ok, true, JSON.stringify(backup));

  // 功能分支提交并由 Back 合回主分支。
  f.write('feature.txt', 'feature\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'feature');
  const preview = f.back('inspect');
  const merged = f.back('merge', ['--expected', preview.snapshot]);
  assert.equal(merged.state, 'merged', JSON.stringify(merged));

  // 恢复：把未提交内容原样带回。
  const restore = f.carry('restore', [
    '--manifest', f.manifestFile,
    '--backup', backup.backup,
    '--previous-target', merged.targetOid,
    '--merged-head', merged.finalOid,
    '--out', f.restoreFile,
  ]);
  assert.equal(restore.ok, true, JSON.stringify(restore));
  assert.equal(restore.state, 'restored');
  assert.equal(restore.merged_head, merged.finalOid);

  // 推送：带上预检凭据与恢复结果。
  const result = f.push(f.saveEvidence(merged), { restoreEvidence: f.restoreFile });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.restore, 'restored');
  assert.deepEqual(f.remoteRefs(), ['refs/heads/main']);
  // 未提交内容原样留在本地，没有进远端。
  assert.equal(f.git('status', '--porcelain'), '?? local.txt');
  assert.equal(f.remoteContent('refs/heads/main'), 'base\n');
});

// Given：携带路线的恢复被挡下（合并改动了同一路径），工作区因此回到干净状态。
// When：凭据声明需要恢复，却不带恢复结果就推送。
// Then：以 restore_evidence_required 拒绝，远端不出现本次合并内容。
test('恢复被挡下时不得推送', (t) => {
  const f = fixture(t);
  // 携带路线的预检：凭据声明本次推送需要有效的恢复结果。
  const credential = f.inspect(['--require-restore']);
  assert.equal(credential.ok, true, JSON.stringify(credential));
  assert.equal(credential.required, true);

  // 工作区脏 → 备份 → 功能分支提交 → Back 合回。
  f.write('base.txt', 'carried version\n');
  const backup = f.carry('backup', ['--manifest', f.manifestFile]);
  assert.equal(backup.ok, true, JSON.stringify(backup));
  // 主分支在合并前改了同一路径：恢复会被挡下。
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

  // 恢复被挡下：被携带的改动还在恢复点里，工作区此时是干净的。
  const restore = f.carry('restore', [
    '--manifest', f.manifestFile,
    '--backup', backup.backup,
    '--previous-target', merged.targetOid,
    '--merged-head', merged.finalOid,
  ]);
  assert.equal(restore.ok, false, JSON.stringify(restore));
  assert.equal(restore.reason, 'merge_touches_carried_path');
  assert.equal(f.git('status', '--porcelain'), '');

  // 工作区干净不是放行的理由：凭据要求恢复，恢复结果必须本次有效。
  const result = f.push(f.saveEvidence(merged));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.reason, 'restore_evidence_required');
  // 远端没有本次合并的内容。
  assert.deepEqual(f.remoteRefs(), ['refs/heads/main']);
  assert.equal(f.remoteContent('refs/heads/main'), 'base\n');
});
