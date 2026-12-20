import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  PlanError,
  collectScope,
  literalPathspec,
  parseStatusZ,
  runGit,
  runGitBuffer,
  stepToDict,
  topologicalOrder,
} from './gitup_semantic.mjs';

export const REUSE_REJECTED = 'scope_reuse_rejected';
const READ_ONLY = { GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' };
const OPERATION_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST = /^[0-9a-f]{64}$/;

function reject(message) {
  throw new PlanError(REUSE_REJECTED, message);
}

function git(cwd, ...args) {
  const result = runGit(args, cwd, READ_ONLY);
  if (result.status !== 0) reject(`cannot verify ${args[0]}: ${result.stderr.trim()}`);
  return result.stdout;
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function exists(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function repository(cwd) {
  const root = fs.realpathSync.native(git(cwd, 'rev-parse', '--show-toplevel').trimEnd());
  if (path.relative(root, fs.realpathSync.native(cwd))) reject('run scoped plans from the repository root');
  const gitDir = fs.realpathSync.native(git(root, 'rev-parse', '--absolute-git-dir').trimEnd());
  const branch = git(root, 'symbolic-ref', '--quiet', 'HEAD').trimEnd();
  const head = git(root, 'rev-parse', '--verify', 'HEAD^{commit}').trimEnd();
  if (!branch.startsWith('refs/heads/') || !OID.test(head)) reject('cannot prove the branch and baseline');
  if (OPERATION_MARKERS.some((name) => exists(path.join(gitDir, name)))) reject('a Git operation is in progress');
  // 校验与实际提交必须看到同一段历史，不能用 graft 或 replace 隐藏改动。
  const replacements = process.env.GIT_REPLACE_REF_BASE || 'refs/replace/';
  const grafts = process.env.GIT_GRAFT_FILE || git(root, 'rev-parse', '--git-path', 'info/grafts').trimEnd();
  if (exists(path.resolve(root, grafts)) || git(root, 'for-each-ref', '--count=1', replacements).trim()) {
    reject('cannot prove the baseline with replacement history');
  }
  return { root, git_dir: gitDir, branch, head };
}

function worktreeState(root, file, status, indexEntry) {
  const parts = file.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') ||
      file.includes('\\') || path.win32.isAbsolute(file) || /^[a-z]:/i.test(file)) {
    reject(`unsafe planned path: ${file}`);
  }
  let absolute = root;
  // 父目录若被替换成符号链接或 junction，不能沿着它去读文件。
  for (const part of parts.slice(0, -1)) {
    absolute = path.join(absolute, part);
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat && status === ' D') return null;
    if (!stat?.isDirectory() || stat.isSymbolicLink()) reject(`unsafe parent of planned path: ${file}`);
  }
  absolute = path.join(absolute, parts.at(-1));
  const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat && status === ' D') return null;
  if (stat?.isSymbolicLink() && status !== ' D') {
    return ['link', digest(fs.readlinkSync(absolute, { encoding: 'buffer' }))];
  }
  if (!stat?.isFile() || status === ' D') reject(`planned path is not a changed file: ${file}`);
  const bytes = fs.readFileSync(absolute);
  // 原字节防止漏掉未跟踪项和仅行尾差异；Git blob 还约束 attributes/clean filter 的结果。
  const args = ['hash-object', '--stdin', ...(indexEntry?.startsWith('120000 ') ? ['--no-filters'] : [`--path=${file}`])];
  const blob = runGitBuffer(args, root, bytes, READ_ONLY);
  const oid = blob.stdout.toString('utf8').trim();
  if (blob.status !== 0 || !OID.test(oid)) reject(`cannot hash planned path: ${file}`);
  return ['file', stat.mode & 0o111, digest(bytes), oid];
}

function planDigest(steps, root) {
  const files = collectScope(steps);
  const status = parseStatusZ(git(root, 'status', '--porcelain=v1', '-uall', '--no-renames', '--ignore-submodules=none', '-z'));
  if (status.some((item) => item.status !== '??' && item.status[0] !== ' ')) {
    reject('the index already has staged changes or conflicts');
  }
  const statusByPath = new Map(status.map((item) => [item.path, item.status]));
  const index = new Map(git(root, 'ls-files', '--stage', '-z', '--', ...files.map(literalPathspec))
    .split('\0').filter(Boolean).map((entry) => {
      const tab = entry.indexOf('\t');
      return [entry.slice(tab + 1), entry.slice(0, tab)];
    }));
  const state = files.map((file) => {
    const code = statusByPath.get(file);
    const entry = index.get(file);
    if (!code || entry?.startsWith('160000 ')) reject(`planned path is not a changed file: ${file}`);
    return [file, code, entry ?? null, worktreeState(root, file, code, entry)];
  });
  const fileMode = git(root, 'config', '--type=bool', '--default', 'true', '--get', 'core.filemode').trim();
  return digest(JSON.stringify([steps.map(stepToDict), fileMode, state]));
}

/** 只读捕获，与展示的原计划一同保留在当前会话。 */
export function captureScopeCredential(steps, cwd) {
  topologicalOrder(steps);
  const { root, git_dir, branch, head } = repository(cwd);
  return { version: 1, root, git_dir, branch, baseline: head, digest: planDigest(steps, root) };
}

/** 在任何实际暂存前复查原计划；允许同分支未触及计划路径的提交领先。 */
export function verifyScopeCredential(steps, cwd, credential) {
  if (credential?.version !== 1 || !OID.test(credential.baseline ?? '') || !DIGEST.test(credential.digest ?? '')) {
    reject('the original planning credential is missing or invalid');
  }
  const { root, git_dir, branch, head } = repository(cwd);
  if (root !== credential.root || git_dir !== credential.git_dir) reject('the repository changed');
  if (branch !== credential.branch) reject('the branch changed');
  if (head !== credential.baseline) {
    if (git(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false' ||
        runGit(['merge-base', '--is-ancestor', credential.baseline, head], root, READ_ONLY).status !== 0) {
      reject('the planning baseline is no longer provable');
    }
    // 不传路径以关闭历史简化；用逐父差异枚举 merge，不能只看范围两端的树。
    const touched = new Set(git(root, 'log', '--full-history', '--diff-merges=separate', '--root', '--no-renames',
      '--no-ext-diff', '--no-show-signature', '--no-color', '--ignore-submodules=none', '--name-only', '--format=',
      '-z', `${credential.baseline}..${head}`).split('\0'));
    for (const file of collectScope(steps)) {
      if (touched.has(file)) reject(`a later commit touched the planned path: ${file}`);
    }
  }
  if (planDigest(steps, root) !== credential.digest) reject('the reviewed plan or planned file content changed');
  // 快照在同一进程中构造；执行器还会核对构造快照前后 HEAD 未变。
  return head;
}
