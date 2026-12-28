#!/usr/bin/env node
/**
 * carry.mjs —— `-bP` 脏工作区的「原样携带」执行器。
 *
 * 组合路由 `-bP` 在工作区有未提交改动时，先由 Agent 用 AskUserQuestion 取得
 * 用户授权；只有用户选择「原样携带，再推送」时才允许进入本脚本的写操作。
 * 选择「停止，保持原状」或未授权时，Agent 不调用本脚本，仓库不发生任何写入。
 *
 * 三个子命令，构成一条可复核的链：
 *
 * - `inspect`  只读。给出当前改动清单与 carry 指纹，并报告隐藏路径、子模块
 *               等无法原样携带的情形。
 * - `backup`   写。先复核指纹与 inspect 时一致，再用本地 stash 备份建立
 *               恢复点，同时写出 carry 清单（manifest）。备份只收非忽略项，
 *               忽略文件不进备份。
 * - `restore`  写。合并完成后按清单恢复 staged/unstaged 双层与未跟踪文件，
 *               并逐路径做内容级校验（不是路径或状态字母相同）。
 *
 * 保守停止的情形（都保留恢复点 OID，不 push，不回滚，不删备份）：
 *   - 合并后的内容与携带所基于的基线不一致（目标合并可能改了同一路径）；
 *   - 合并新增的文件与被携带的未跟踪文件撞名；
 *   - 路径的 index 状态超出本执行器可还原的范围；
 *   - 恢复后的内容校验不通过。
 *
 * 输出：单行 JSON。退出码 0 表示该子命令的目标达成，1 表示失败，2 表示用法或前置条件错误。
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

let cwd = process.cwd();

/** 执行 git；accepted 指定允许的退出码，默认只接受 0。 */
function git(args, accepted = [0]) {
  const result = spawnSync('git', args, {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 32 * 1024 * 1024,
  });
  const status = result.status;
  const out = result.stdout ? result.stdout.toString('utf8') : '';
  const err = result.stderr ? result.stderr.toString('utf8') : '';
  if (!accepted.includes(status)) {
    throw new Error(`${args[0]}: ${result.error?.message || err.trim() || `exit ${status}`}`);
  }
  return { code: status, out, err };
}

/** 取 git 标准输出（去尾换行）。 */
function text(args) {
  return git(args).out.replace(/\r?\n$/, '');
}

/** 读取工作区文件的内容摘要与模式。 */
function digestEntry(absolute) {
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false };
    throw error;
  }
  const hash = createHash('sha256');
  const mode = stat.mode & 0o777;
  if (stat.isSymbolicLink()) {
    hash.update('symlink\0');
    hash.update(fs.readlinkSync(absolute, 'utf8'));
    return { exists: true, type: 'symlink', mode, digest: hash.digest('hex') };
  }
  if (!stat.isFile()) {
    return { exists: true, type: 'other', mode, digest: null };
  }
  hash.update('file\0');
  hash.update(fs.readFileSync(absolute));
  return { exists: true, type: 'file', mode, digest: hash.digest('hex') };
}

/** 读取工作区改动清单（排除忽略项，包含未跟踪文件）。 */
function readChanges() {
  const status = git(['status', '--porcelain=v1', '-z', '--renames', '--untracked-files=all']).out;
  const parts = status.split('\0');
  const changes = [];
  for (let index = 0; index < parts.length - 1; index += 1) {
    const xy = parts[index].slice(0, 2);
    const name = parts[index].slice(3);
    const change = { path: name, index: xy[0], worktree: xy[1] };
    if (/[RC]/.test(xy)) change.originalPath = parts[++index];
    changes.push(change);
  }
  return changes;
}

/** 读取 index 中每个路径的 blob OID 与 mode。 */
function readIndexEntries() {
  const index = git(['ls-files', '--stage', '-z']).out;
  const entries = new Map();
  for (const record of index.split('\0')) {
    if (!record) continue;
    const match = /^([0-7]+) ([0-9a-f]+) ([0-9]+)\t(.*)$/.exec(record);
    if (!match) continue;
    entries.set(match[4], { mode: match[1], oid: match[2], stage: match[3] });
  }
  return entries;
}

/** 找出 index 中被 assume-unchanged / skip-worktree 隐藏的路径。 */
function readHiddenPaths() {
  return git(['ls-files', '-v', '-z']).out.split('\0')
    .filter((entry) => /^[Sa-z] /.test(entry)).map((entry) => entry.slice(2));
}

/** 找出 index 中的子模块路径（mode 160000）。 */
function readSubmodulePaths(entries) {
  return [...entries.entries()].filter(([, value]) => value.mode === '160000').map(([name]) => name);
}

/**
 * 读某个树对象里某路径的 blob OID；路径不存在时返回 null。
 * 路径用 literal pathspec 传入，避免被通配符或魔数解释。
 */
function blobAt(treeish, relativePath) {
  const result = git(['ls-tree', treeish, '--', `:(literal)${relativePath}`], [0, 1]);
  if (result.code !== 0) return null;
  const line = result.out.split('\n').find((item) => item.trim());
  if (!line) return null;
  const match = /^(\d+)\s+\S+\s+([0-9a-f]{40,64})\t/.exec(line);
  return match ? match[2] : null;
}

/**
 * 把当前改动折成一条指纹。
 * 指纹覆盖路径集合、index 状态、暂存内容 OID、工作区内容摘要与模式，
 * 因此内容变化一定会改变指纹。
 */
function carryFingerprint(changes, entries) {
  const hash = createHash('sha256');
  const list = [...changes].sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const change of list) {
    const absolute = path.resolve(cwd, change.path);
    const entry = entries.get(change.path) ?? null;
    const worktree = digestEntry(absolute);
    hash.update(`${change.path}\0${change.index}\0${change.worktree}\0`);
    hash.update(entry ? `${entry.mode}:${entry.oid}` : 'none');
    hash.update('\0');
    hash.update(worktree.exists ? `${worktree.type}:${worktree.mode}:${worktree.digest ?? ''}` : 'missing');
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * index 状态与工作区状态 → 携带类别。
 * 键是 porcelain 的两列状态，值是恢复方式。
 *
 * 只保留能逐路径证明原样的组合：未跟踪、暂存新增、暂存改动（含工作区再改）、
 * 仅工作区改动。删除类组合（暂存删除、工作区删除）默认拒绝：stash 对删除的
 * 记录方式不足以证明「原样」，宁可停下也不做一次说不好算还原的写入。
 */
const KIND_BY_STATUS = {
  '??': 'untracked',
  'A ': 'staged_add',
  'AM': 'staged_modified',
  'M ': 'staged_modified',
  'MM': 'staged_modified',
  ' M': 'tracked_modified',
  'D ': 'unsupported',
  ' D': 'unsupported',
};

/**
 * 逐路径展开 carry 清单。
 * kind 决定恢复方式；不可还原的组合会被标成 blocked，由调用方停止。
 */
function buildManifest(changes, entries) {
  return changes.map((change) => {
    const absolute = path.resolve(cwd, change.path);
    const worktree = digestEntry(absolute);
    const entry = entries.get(change.path) ?? null;
    return {
      path: change.path,
      indexStatus: change.index,
      worktreeStatus: change.worktree,
      stagedOid: entry?.oid ?? null,
      stagedMode: entry?.mode ?? null,
      worktree: worktree.exists ? { type: worktree.type, mode: worktree.mode, digest: worktree.digest } : null,
      kind: KIND_BY_STATUS[`${change.index}${change.worktree}`] ?? 'unsupported',
    };
  });
}

/** 校验工作区内容与清单一致（内容级校验，不看路径或状态字母）。 */
function verifyAgainstManifest(manifest) {
  const entries = readIndexEntries();
  const mismatches = [];
  for (const item of manifest) {
    const absolute = path.resolve(cwd, item.path);
    const worktree = digestEntry(absolute);
    const expected = item.worktree;
    if (item.kind === 'worktree_delete') {
      // 原样携带要求该路径在工作区仍然不存在。
      if (worktree.exists) mismatches.push({ path: item.path, field: 'worktree', expected: 'absent', actual: 'present' });
    } else if (expected) {
      if (!worktree.exists) {
        mismatches.push({ path: item.path, field: 'worktree', expected: expected.digest, actual: 'missing' });
      } else if (worktree.type !== expected.type || worktree.mode !== expected.mode || worktree.digest !== expected.digest) {
        mismatches.push({ path: item.path, field: 'worktree', expected: expected.digest, actual: worktree.digest });
      }
    }
    const entry = entries.get(item.path) ?? null;
    const actualOid = entry?.oid ?? null;
    if (item.kind === 'staged_delete') {
      if (actualOid !== null) mismatches.push({ path: item.path, field: 'index', expected: 'absent', actual: actualOid });
    } else if (actualOid !== item.stagedOid) {
      mismatches.push({ path: item.path, field: 'index', expected: item.stagedOid, actual: actualOid });
    }
  }
  return mismatches;
}

/** 只读检查：给出改动清单、指纹与阻塞原因。 */
function inspect() {
  const hidden = readHiddenPaths();
  const entries = readIndexEntries();
  const changes = readChanges();
  const changed = new Set(changes.map((change) => change.path));
  // 只有本身带本地改动的子模块才算阻碍；干净的子模块不影响原样携带。
  const submodules = readSubmodulePaths(entries).filter((name) => changed.has(name));
  const fingerprint = carryFingerprint(changes, entries);
  const reasons = [];
  if (hidden.length) reasons.push({ reason: 'hidden_index_paths', paths: hidden });
  if (submodules.length) reasons.push({ reason: 'submodule_paths', paths: submodules });
  if (!changes.length) {
    return {
      ok: reasons.length === 0,
      stage: 'inspect',
      state: reasons.length ? 'blocked' : 'clean',
      changes: [],
      fingerprint,
      reasons,
    };
  }
  const manifest = buildManifest(changes, entries);
  const unsupported = manifest.filter((item) => item.kind === 'unsupported');
  if (unsupported.length) reasons.push({ reason: 'unsupported_index_state', paths: unsupported.map((item) => item.path) });
  return {
    ok: reasons.length === 0,
    stage: 'inspect',
    state: reasons.length ? 'blocked' : 'dirty',
    changes: manifest,
    fingerprint,
    reasons,
  };
}

/** 建立恢复点：本地 stash 备份 + carry 清单。 */
function backup(options) {
  const current = inspect();
  if (!current.ok) {
    return {
      ok: false,
      stage: 'backup',
      state: 'blocked',
      reason: current.reasons[0]?.reason ?? 'blocked',
      reasons: current.reasons ?? [],
      fingerprint: current.fingerprint,
    };
  }
  if (current.state === 'clean') {
    return { ok: false, stage: 'backup', state: 'clean', reason: 'nothing_to_carry' };
  }
  if (options.expected && options.expected !== current.fingerprint) {
    return {
      ok: false,
      stage: 'backup',
      state: 'blocked',
      reason: 'snapshot_changed',
      detail: 'the working tree changed after the carry was confirmed',
      fingerprint: current.fingerprint,
    };
  }

  const message = `git-up carry backup ${current.fingerprint.slice(0, 12)}`;
  // --include-untracked 收未跟踪文件；忽略文件不进备份，原地保留。
  const stash = git(['stash', 'push', '--include-untracked', '-m', message], [0, 1]);
  if (stash.code !== 0) {
    return { ok: false, stage: 'backup', state: 'failed', reason: 'stash_failed', detail: stash.err.trim() };
  }
  const list = git(['stash', 'list', '--format=%H%x09%gs']).out.split(/\r?\n/).filter(Boolean);
  const found = list.find((line) => line.includes(message));
  if (!found) {
    return { ok: false, stage: 'backup', state: 'failed', reason: 'backup_not_found', detail: 'the stash entry could not be located' };
  }
  const backupOid = found.split('\t')[0];
  const remaining = readChanges();
  if (remaining.length) {
    return { ok: false, stage: 'backup', state: 'failed', reason: 'workspace_not_cleared', detail: 'the working tree still has changes after the backup' };
  }
  const manifest = current.changes;
  if (options.manifest) {
    fs.writeFileSync(options.manifest, JSON.stringify({ backup: backupOid, fingerprint: current.fingerprint, changes: manifest }, null, 2), 'utf8');
  }
  return {
    ok: true,
    stage: 'backup',
    state: 'backed_up',
    backup: backupOid,
    fingerprint: current.fingerprint,
    carried: manifest.map((item) => item.path),
    manifest_written: Boolean(options.manifest),
  };
}

/**
 * 合并后恢复：按清单还原 staged/unstaged 双层与未跟踪文件，并做内容级校验。
 *
 * 碰撞判定基于「携带所基于的基线」而非合并前后之差：
 * 备份 stash 的第一个父提交是备份当时的 HEAD，携带内容就是叠加在它之上的。
 * 合并后的树若在同一路径上与该基线不同，说明合并改动了这条路径，
 * 此时原样恢复会覆盖合并结果，保守停下。
 */
function restore(options) {
  if (!options.backup) {
    return { ok: false, stage: 'restore', state: 'blocked', reason: 'backup_required' };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(options.manifest, 'utf8'));
  } catch (error) {
    return { ok: false, stage: 'restore', state: 'blocked', reason: 'manifest_unreadable', detail: error.message };
  }
  const backupOid = options.backup;
  const items = manifest.changes ?? [];
  const previousTarget = options.previousTarget;
  const mergedHead = options.mergedHead;
  if (!previousTarget || !mergedHead) {
    return { ok: false, stage: 'restore', state: 'blocked', reason: 'merge_context_required', detail: 'the previous target and the merged head are required' };
  }

  const baseline = `${backupOid}^1`;
  // 合并目标必须在合并前后的两个提交之间，否则现场与预期不符。
  if (git(['merge-base', '--is-ancestor', previousTarget, mergedHead], [0, 1]).code !== 0) {
    return {
      ok: false,
      stage: 'restore',
      state: 'blocked',
      reason: 'merge_context_mismatch',
      detail: 'the merged head does not descend from the previous target',
      backup: backupOid,
    };
  }
  const touched = [];
  const collisions = [];
  for (const item of items) {
    const baselineBlob = blobAt(baseline, item.path);
    const mergedBlob = blobAt(mergedHead, item.path);
    if (item.kind === 'untracked') {
      // 未跟踪文件若在合并结果里已有同名条目，恢复会覆盖合并产物。
      if (mergedBlob !== null) collisions.push(item.path);
      continue;
    }
    if (mergedBlob !== baselineBlob) touched.push(item.path);
  }
  if (collisions.length) {
    return {
      ok: false,
      stage: 'restore',
      state: 'blocked',
      reason: 'untracked_collision',
      detail: 'the merge produced a path that the carry also carries as untracked',
      paths: collisions,
      backup: backupOid,
    };
  }
  if (touched.length) {
    return {
      ok: false,
      stage: 'restore',
      state: 'blocked',
      reason: 'merge_touches_carried_path',
      detail: 'the merge changed a path that the carry also touches',
      paths: touched,
      backup: backupOid,
    };
  }

  // 按清单恢复。tracked 路径从备份的工作区提交取内容、从备份的 index 父提交取暂存状态；
  // 未跟踪路径从备份的第三个父提交取。
  const failed = [];
  for (const item of items) {
    try {
      if (item.kind === 'untracked') {
        git(['restore', `--source=${backupOid}^3`, '--worktree', '--', `:(literal)${item.path}`]);
      } else if (item.kind === 'staged_delete') {
        git(['update-index', '--force-remove', '--', `:(literal)${item.path}`]);
      } else if (item.kind === 'worktree_delete') {
        git(['restore', `--source=${backupOid}^2`, '--staged', '--', `:(literal)${item.path}`]);
        const absolute = path.resolve(cwd, item.path);
        if (fs.existsSync(absolute)) fs.rmSync(absolute, { force: true });
      } else {
        git(['restore', `--source=${backupOid}`, '--staged', '--worktree', '--', `:(literal)${item.path}`]);
        git(['restore', `--source=${backupOid}^2`, '--staged', '--', `:(literal)${item.path}`]);
      }
    } catch (error) {
      failed.push({ path: item.path, detail: error.message });
    }
  }
  if (failed.length) {
    return {
      ok: false,
      stage: 'restore',
      state: 'blocked',
      reason: 'restore_failed',
      detail: 'some paths could not be restored',
      failures: failed,
      backup: backupOid,
    };
  }

  const mismatches = verifyAgainstManifest(items);
  if (mismatches.length) {
    return {
      ok: false,
      stage: 'restore',
      state: 'blocked',
      reason: 'verification_failed',
      detail: 'the restored content does not match the carried content',
      mismatches,
      backup: backupOid,
    };
  }
  return {
    ok: true,
    stage: 'restore',
    state: 'restored',
    backup: backupOid,
    // 恢复结果绑定到具体那次合并：推送阶段据此判断恢复结果不是空的、也不是上一次的。
    merged_head: mergedHead,
    previous_target: previousTarget,
    verified: items.map((item) => item.path),
  };
}

/** 解析命令行参数。 */
function parseArgs(argv) {
  const options = {
    cwd: '.', manifest: null, expected: null, backup: null, previousTarget: null, mergedHead: null, out: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--cwd') { options.cwd = argv[++index]; continue; }
    if (arg === '--manifest') { options.manifest = argv[++index]; continue; }
    if (arg === '--expected') { options.expected = argv[++index]; continue; }
    if (arg === '--backup') { options.backup = argv[++index]; continue; }
    if (arg === '--previous-target') { options.previousTarget = argv[++index]; continue; }
    if (arg === '--merged-head') { options.mergedHead = argv[++index]; continue; }
    if (arg === '--out') { options.out = argv[++index]; continue; }
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const USAGE = `usage: carry.mjs {inspect|backup|restore} --cwd DIR [options]

Carry the uncommitted changes of a -bP run across the Back merge.

  inspect  只读：输出改动清单、carry 指纹与阻塞原因
  backup   建立本地恢复点并写出 carry 清单（只收非忽略项）
  restore  合并后按清单恢复并做内容级校验

  --cwd DIR               repository directory (default: current directory)
  --manifest FILE        carry manifest file written by backup / read by restore
  --expected FINGERPRINT fingerprint to re-check before writing
  --backup OID           backup OID recorded by backup
  --previous-target OID  the target branch OID before the merge
  --merged-head OID      the merged HEAD
  --out FILE             write the result JSON to this file
`;

/** 主流程。 */
export function run(command, options) {
  cwd = path.resolve(options.cwd);
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'].some((key) => process.env[key])) {
    return { ok: false, stage: command, state: 'blocked', reason: 'git_env_override' };
  }
  try {
    cwd = text(['rev-parse', '--show-toplevel']);
  } catch (error) {
    return { ok: false, stage: command, state: 'blocked', reason: 'not_a_repository', detail: error.message };
  }
  if (command === 'inspect') return inspect();
  if (command === 'backup') return backup(options);
  if (command === 'restore') return restore(options);
  return { ok: false, stage: command, state: 'blocked', reason: 'unknown_command' };
}

async function main(argv) {
  const command = argv[0];
  let options;
  try {
    options = parseArgs(argv.slice(1));
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (options.help || !command) {
    process.stdout.write(USAGE);
    return options.help ? 0 : 2;
  }
  if (!['inspect', 'backup', 'restore'].includes(command)) {
    process.stderr.write(USAGE);
    return 2;
  }
  const payload = run(command, options);
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  // 结果落盘：推送阶段凭这份恢复结果判断「恢复已完成且属于同一次合并」。
  if (options.out && payload.ok) {
    try {
      fs.writeFileSync(options.out, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    } catch (error) {
      process.stderr.write(`cannot write the carry result: ${error.message}\n`);
      return 1;
    }
  }
  return payload.ok ? 0 : 1;
}

main(process.argv.slice(2))
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
