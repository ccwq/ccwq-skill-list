#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

let cwd = process.cwd();

function git(args, accepted = [0]) {
  const result = spawnSync('git', args, {
    cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 32 * 1024 * 1024,
  });
  if (!accepted.includes(result.status)) {
    throw new Error(`${args[0]}: ${result.error?.message || result.stderr?.toString().trim() || `exit ${result.status}`}`);
  }
  return { code: result.status, out: result.stdout.toString('utf8'), err: result.stderr.toString('utf8') };
}

function text(args) {
  return git(args).out.replace(/\r?\n$/, '');
}

function head(name) {
  return git(['show-ref', '--verify', '--hash', `refs/heads/${name}`], [0, 128]).out.trim() || null;
}

function targetBranch(explicit) {
  if (explicit !== undefined) {
    if (!explicit || !head(explicit)) return { source: 'selection', reason: 'target_not_local' };
    return { name: explicit, source: 'selection' };
  }
  const configured = git(['config', '--local', '--get-all', 'git-up.mainBranch'], [0, 1]);
  if (configured.code === 0) {
    const names = [...new Set(configured.out.trimEnd().split(/\r?\n/))];
    if (names.length === 1 && names[0] && head(names[0])) return { name: names[0], source: 'config' };
    return { source: 'config', reason: 'invalid_or_conflicting_config' };
  }
  const origin = git(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], [0, 1, 128]).out.trim();
  if (origin) {
    const prefix = 'refs/remotes/origin/';
    if (origin.startsWith(prefix) && head(origin.slice(prefix.length))) {
      return { name: origin.slice(prefix.length), source: 'origin/HEAD' };
    }
    return { source: 'origin/HEAD', reason: 'target_not_local' };
  }
  const candidates = ['main', 'master'].filter(head);
  return candidates.length === 1 ? { name: candidates[0], source: 'conventional' }
    : { source: 'conventional', reason: candidates.length ? 'ambiguous' : 'unknown' };
}

/**
 * 分支现状。
 *
 * repoRoot 是仓库标识：合并证据带上它，下游（推送阶段）才能确认这份证据
 * 出自当前这个仓库，而不是同历史的另一份 clone。
 */
function branchInfo(explicit) {
  const ref = git(['symbolic-ref', '-q', 'HEAD'], [0, 1]).out.trim();
  const current = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
  const sourceOid = current ? head(current) : null;
  const target = targetBranch(explicit);
  const notice = !current ? 'detached' : !sourceOid ? 'unborn' : !target.name ? 'unknown_main'
    : current === target.name ? null : 'not_main';
  return { repoRoot: cwd, current, sourceOid, target, notice };
}

function readChanges() {
  const status = git(['status', '--porcelain=v1', '-z', '--renames', '--untracked-files=all', '--ignore-submodules=none']).out;
  const parts = status.split('\0');
  const changes = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const xy = parts[i].slice(0, 2);
    const name = parts[i].slice(3);
    const change = { path: name, index: xy[0], worktree: xy[1] };
    if (/[RC]/.test(xy)) change.originalPath = parts[++i];
    changes.push(change);
  }
  return changes;
}

function hashField(hash, value) {
  hash.update(`${Buffer.byteLength(value)}:`).update(value);
}

function fingerprint(info, index, changes) {
  const hash = createHash('sha256');
  hashField(hash, JSON.stringify([info.current, info.sourceOid, info.target.name, info.targetOid, changes]));
  hashField(hash, index);
  for (const name of new Set(changes.flatMap(change => [change.path, change.originalPath].filter(Boolean)))) {
    if (name.includes('�') || path.isAbsolute(name) || name.split('/').some(part => part === '..')) {
      throw new Error('Cannot safely read a change path');
    }
    const absolute = path.resolve(cwd, name);
    let stat;
    try { stat = fs.lstatSync(absolute); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      hashField(hash, 'missing');
      continue;
    }
    hashField(hash, `${stat.mode}`);
    if (stat.isSymbolicLink()) hashField(hash, fs.readlinkSync(absolute, { encoding: 'buffer' }));
    else if (stat.isFile()) hashField(hash, fs.readFileSync(absolute));
    else throw new Error(`Unsupported working-tree entry: ${name}`);
  }
  return hash.digest('hex');
}

function inspect(explicit) {
  const info = branchInfo(explicit);
  if (!info.current || !info.sourceOid) return { ...info, state: 'blocked', reason: info.notice };
  const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START'];
  const operation = operations.find(name => fs.existsSync(path.resolve(cwd, text(['rev-parse', '--git-path', name]))));
  if (operation) return { ...info, state: 'blocked', reason: 'operation_in_progress', operation };
  if (!info.target.name) {
    return { ...info, state: 'target_required', branches: text(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split(/\r?\n/).filter(Boolean) };
  }
  if (info.current === info.target.name) return { ...info, state: 'already_main' };
  if (git(['worktree', 'list', '--porcelain', '-z']).out.split('\0').includes(`branch refs/heads/${info.target.name}`)) {
    return { ...info, state: 'blocked', reason: 'target_in_other_worktree' };
  }
  info.targetOid = head(info.target.name);
  if (!info.targetOid) return { ...info, state: 'blocked', reason: 'target_moved' };
  const hiddenPaths = git(['ls-files', '-v', '-z']).out.split('\0')
    .filter(entry => /^[Sa-z] /.test(entry)).map(entry => entry.slice(2));
  if (hiddenPaths.length) return { ...info, state: 'blocked', reason: 'hidden_index_paths', paths: hiddenPaths };
  const changes = readChanges();
  const index = git(['ls-files', '--stage', '-z']).out;
  if (index.split('\0').some(entry => /^[0-7]+ [0-9a-f]+ [123]\t/.test(entry))) {
    return { ...info, state: 'blocked', reason: 'unmerged_index', changes };
  }
  const snapshot = fingerprint(info, index, changes);
  let mergeType;
  const ancestor = (a, b) => git(['merge-base', '--is-ancestor', a, b], [0, 1]).code === 0;
  if (ancestor(info.sourceOid, info.targetOid)) mergeType = 'already_merged';
  else if (ancestor(info.targetOid, info.sourceOid)) mergeType = 'fast_forward';
  else {
    if (git(['merge-base', info.targetOid, info.sourceOid], [0, 1]).code === 1) {
      return { ...info, state: 'blocked', reason: 'unrelated_histories', changes, snapshot };
    }
    // merge-tree 不切分支、不碰 index 或工作区；它可能写入未引用的对象。
    const check = git(['merge-tree', '--write-tree', '--name-only', '-z', info.targetOid, info.sourceOid], [0, 1]);
    if (check.code === 1) {
      const conflicts = check.out.split('\0').slice(1);
      return { ...info, state: 'conflict', paths: conflicts.slice(0, conflicts.indexOf('')), changes, snapshot };
    }
    mergeType = 'merge_commit';
  }
  return { ...info, state: changes.length ? 'dirty' : 'ready', mergeType, changes, snapshot };
}

function merge(explicit, expected) {
  const initial = inspect(explicit);
  if (initial.state !== 'ready' || initial.snapshot !== expected) {
    return { ...initial, state: 'blocked', reason: initial.state === 'ready' ? 'snapshot_changed' : (initial.reason || initial.state) };
  }
  let phase = 'switch';
  try {
    git(['switch', '--no-guess', '--no-overwrite-ignore', '--no-recurse-submodules', '--', initial.target.name]);
    phase = 'verify_switch';
    if (text(['symbolic-ref', 'HEAD']) !== `refs/heads/${initial.target.name}` || text(['rev-parse', 'HEAD']) !== initial.targetOid
        || head(initial.current) !== initial.sourceOid || readChanges().length) {
      throw new Error('Branch, commit or working tree changed unexpectedly after switch');
    }
    if (initial.mergeType !== 'already_merged') {
      phase = 'merge';
      git(['-c', 'rerere.enabled=false', 'merge', '--no-edit', '--no-autostash', '--no-overwrite-ignore',
        initial.mergeType === 'fast_forward' ? '--ff-only' : '--no-ff', '-s', 'ort', initial.sourceOid]);
    }
    phase = 'verify_merge';
    const finalOid = text(['rev-parse', 'HEAD']);
    if (text(['symbolic-ref', 'HEAD']) !== `refs/heads/${initial.target.name}`
        || (initial.mergeType === 'fast_forward' && finalOid !== initial.sourceOid)
        || git(['merge-base', '--is-ancestor', initial.sourceOid, finalOid], [0, 1]).code !== 0) {
      throw new Error('Final branch or ancestry does not match the merge');
    }
    return { ...initial, state: 'merged', finalOid, remainingChanges: readChanges() };
  } catch (error) {
    return { ...initial, state: 'interrupted', phase, error: error.message, currentAfter: branchInfo(explicit).current };
  }
}

function run() {
  const [command, ...args] = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (!['--cwd', '--target', '--expected'].includes(key) || Object.hasOwn(options, key) || !args[i + 1]) {
      throw new Error('Usage: back.mjs branch|inspect|merge --cwd <repo> [--target <local-branch>] [--expected <snapshot>]');
    }
    options[key] = args[i + 1];
  }
  if (!['branch', 'inspect', 'merge'].includes(command) || !options['--cwd']
      || (command === 'merge' ? !/^[0-9a-f]{64}$/.test(options['--expected'] ?? '') : options['--expected'])
      || (command === 'branch' && options['--target'])) {
    throw new Error('Invalid back command or options');
  }
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'].some(key => process.env[key])) {
    throw new Error('Unset Git worktree/index overrides before using back');
  }
  cwd = path.resolve(options['--cwd']);
  cwd = text(['rev-parse', '--show-toplevel']);
  const target = options['--target'];
  const result = command === 'branch' ? branchInfo() : command === 'inspect' ? inspect(target) : merge(target, options['--expected']);
  if (command === 'merge' && result.state !== 'merged') process.exitCode = 1;
  console.log(JSON.stringify(result));
}

try { run(); } catch (error) {
  console.log(JSON.stringify({ state: 'error', error: error.message }));
  process.exitCode = 1;
}
