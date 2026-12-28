#!/usr/bin/env node
/**
 * push_main.mjs —— 把「已验证的 Back 合并结果」推送到固定 upstream。
 *
 * 本脚本是组合路由（`-bP` / `-pcbP`）里 push 阶段的唯一 Git 级执行器。
 * 它不接受「随便推一个分支」的请求：必须带上
 *   1) precheck 阶段采集的推送凭据（credential），以及
 *   2) back.mjs merge 的结果（merge evidence），
 * 两者都必须与当前仓库状态完全对得上。
 *
 * 两个子命令：
 * - `inspect` 只读。在提交/合并之前绑定目标：读本地主分支的既有 upstream、
 *   唯一推送地址，产出不含地址本身的凭据（仓库根 / 目标分支 / remote /
 *   完整 ref / 地址摘要）。凭据落盘后由 push 阶段原样带回并逐项比对。
 * - `push`    写。拿凭据与合并证据一起推送：凭据是唯一的目标来源，失败后
 *   不重新采集目标，只在每次重试前复核目标是否漂移。
 *
 * 设计约束（来自组合升级规格）：
 * - 推送只绑定「已验证的 Back 合并结果」：evidence.state 必须是 merged，
 *   且合并后的 OID 等于当前 HEAD、目标分支等于当前分支、被合入的源提交
 *   仍是 HEAD 的祖先。没有成功 Back 的组合路由没有旁路可推送。
 * - 目标由预检凭据固定：仓库根、主分支、remote、远端完整 ref、推送地址摘要
 *   五项在 inspect 时采集，push 时逐项比对；任一项变化都停下（漂移）。
 * - 跨仓阻断：合并证据携带仓库标识，与凭据、与当前仓库根必须一致，
 *   同历史的另一份 clone 产出的证据不能在这里复用。
 * - 只推主分支：目标分支必须等于按本仓库配置解析出的本地主分支；
 *   把 feature 指定为目标一律拒绝。
 * - 只推送一个 ref：使用显式 refspec `<mergedOid>:refs/heads/<remote>`，
 *   覆盖 push.default 与 remote.<name>.push 的多 refspec 行为。
 * - 禁止连带推送：--no-follow-tags 关闭 followTags，--recurse-submodules=no
 *   关闭 push.recurseSubmodules=on-demand 的子模块递归推送。
 * - mirror 配置保守拒绝；pushurl 多地址保守拒绝（避免凭据 URL 外泄）。
 * - 不创建 upstream、不改 remote/PUSH 配置、不 force、不为重试 NFF 而 fetch。
 * - 只有网络/传输类失败才重试：每轮 2 次、共 2 轮，轮内间隔 10s、轮间 25s。
 *   等待时间可注入（--wait-ms / --round-wait-ms），供测试避免真实等待。
 * - 脏工作区必须给出恢复凭据：走携带路线时（预检带 --require-restore），
 *   推送必须带上 carry.mjs restore 的结果，且该结果的 state 是 restored、
 *   并且属于同一次合并（合并 OID 相同）。恢复被挡下时工作区可能已经回到
 *   干净状态，这时不因为「看起来干净」就放行。干净路线（预检不带该开关）
 *   在工作区仍有未提交改动时同样要求恢复结果。空结果或旧结果都拒绝。
 *
 * 输出：单行 JSON。退出码 0 表示成功，1 表示执行失败，2 表示用法或前置条件错误。
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_ROUNDS = 2;             // 重试轮数
const ATTEMPTS_PER_ROUND = 2;     // 每轮尝试次数
const DEFAULT_WAIT_MS = 10_000;   // 轮内间隔
const DEFAULT_ROUND_WAIT_MS = 25_000; // 轮间间隔

let cwd = process.cwd();

/** 执行 git 并返回结果，不抛异常。 */
function git(args, accepted = [0]) {
  const result = spawnSync('git', args, {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: 0 },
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

/** 取 git 的标准输出（去掉末尾换行）。 */
function text(args) {
  return git(args).out.replace(/\r?\n$/, '');
}

/**
 * 抹掉输出里可能出现的凭据。
 * 形如 https://user:token@host/ 或 ssh://git@host 的 userinfo 段会被替换。
 */
function redact(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1***@');
}

/** 同步等待。用 Atomics.wait 阻塞当前线程，避免引入异步流程。 */
function sleepSync(ms) {
  if (!ms || ms <= 0) return;
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

/** 不可重试的失败特征。命中即立刻停止，不再重试。 */
const FATAL_PATTERNS = [
  /authentication failed/i,
  /invalid username or password/i,
  /permission denied/i,
  /403 forbidden/i,
  /repository not found/i,
  /does not appear to be a git repository/i,
  /non-fast-forward/i,
  /fetch first/i,
  /updates were rejected/i,
  /stale info/i,
  /protected branch/i,
  /pre-receive hook declined/i,
  /hook declined/i,
  /update_ref denied/i,
  /remote rejected/i,
  /certificate problem/i,
  /no upstream/i,
  /could not read username/i,
  /terminal prompts disabled/i,
];

/**
 * 可重试的网络/传输失败特征。
 *
 * 只匹配真正的传输失败：HTTP 5xx 的几种常见写法都要覆盖（"HTTP 500"、
 * "The requested URL returned error: 500"、"error: 502"）。
 * TLS/SSL 只匹配握手或证书链路的具体错误，不匹配 URL 路径里出现的
 * "ssl"/"tls" 字样（那会把地址路径误判成网络故障而白白重试）。
 */
const RETRYABLE_PATTERNS = [
  /could not resolve host/i,
  /temporary failure in name resolution/i,
  /failed to connect/i,
  /connection refused/i,
  /connection reset/i,
  /connection timed out/i,
  /operation timed out/i,
  /timed out/i,
  /early eof/i,
  /rpc failed/i,
  /remote end hung up unexpectedly/i,
  /unexpected disconnect/i,
  /recv failure/i,
  /send failure/i,
  /empty reply from server/i,
  /\bHTTP\s*5\d\d\b/i,
  /\breturned error:\s*5\d\d\b/i,
  /\bstatus code\s*5\d\d\b/i,
  /\berror:\s*5\d\d\b/i,
  /ssl_error/i,
  /SSL certificate/i,
  /SSL peer certificate/i,
  /ssl_connect/i,
  /gnutls_handshake/i,
  /\btls handshake\b/i,
  /\bschannel\b[^\n]*\berror\b/i,
];

/**
 * 给推送失败分类。
 * 返回 { code, retriable }；code 用于报告，retriable 决定是否重试。
 */
export function classifyFailure(output) {
  const text = String(output ?? '');
  for (const pattern of FATAL_PATTERNS) {
    if (pattern.test(text)) return { code: 'push_rejected', retriable: false };
  }
  for (const pattern of RETRYABLE_PATTERNS) {
    if (pattern.test(text)) return { code: 'network_error', retriable: true };
  }
  return { code: 'push_failed', retriable: false };
}

/** 读取并解析 back.mjs merge 的结果文件。 */
function readEvidence(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read the merge evidence: ${error.message}`);
  }
  let evidence;
  try {
    evidence = JSON.parse(raw);
  } catch {
    throw new Error('the merge evidence is not valid JSON');
  }
  if (!evidence || evidence.state !== 'merged') {
    throw new Error('the merge evidence does not record a successful merge');
  }
  if (!/^[0-9a-f]{40,64}$/.test(String(evidence.finalOid ?? ''))) {
    throw new Error('the merge evidence does not record the merged commit');
  }
  if (!/^[0-9a-f]{40,64}$/.test(String(evidence.sourceOid ?? ''))) {
    throw new Error('the merge evidence does not record the merged source commit');
  }
  if (!evidence.target || typeof evidence.target.name !== 'string' || !evidence.target.name) {
    throw new Error('the merge evidence does not record the merge target');
  }
  if (typeof evidence.repoRoot !== 'string' || !evidence.repoRoot) {
    throw new Error('the merge evidence does not record the repository identity');
  }
  return evidence;
}

/**
 * 读取预检阶段采集的推送凭据。
 *
 * 凭据在提交/合并之前采集，推送时只做比对：不再重新采集，也不因为失败
 * 就把新读到的地址当成新目标。凭据里没有地址本身，只有摘要。
 *
 * required 是布尔：走携带路线时为 true，表示本次推送必须带着有效的
 * 恢复结果，与推送时工作区是否干净无关。
 */
function readCredential(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read the push credential: ${error.message}`);
  }
  let credential;
  try {
    credential = JSON.parse(raw);
  } catch {
    throw new Error('the push credential is not valid JSON');
  }
  const required = ['repo_root', 'branch', 'remote', 'remote_branch', 'full_ref', 'push_url_digest'];
  for (const key of required) {
    if (typeof credential[key] !== 'string' || !credential[key]) {
      throw new Error(`the push credential does not record ${key}`);
    }
  }
  if (typeof credential.required !== 'boolean') {
    throw new Error('the push credential does not record whether a restore is required');
  }
  return credential;
}

/** 本地分支是否存在。 */
function hasLocalBranch(name) {
  return git(['show-ref', '--verify', '--hash', `refs/heads/${name}`], [0, 128]).out.trim() !== '';
}

/**
 * 解析本仓库的本地主分支。
 *
 * 规则与 back.mjs 保持一致：先看 git-up.mainBranch 配置，再看 origin/HEAD，
 * 最后看 main/master 惯例名。解析不出或存在冲突时返回 null，由调用方停下。
 */
function resolveMainBranch() {
  const configured = git(['config', '--local', '--get-all', 'git-up.mainBranch'], [0, 1]);
  if (configured.code === 0) {
    const names = [...new Set(configured.out.trimEnd().split(/\r?\n/))];
    if (names.length === 1 && names[0] && hasLocalBranch(names[0])) return names[0];
    return null;
  }
  const origin = git(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], [0, 1, 128]).out.trim();
  if (origin) {
    const prefix = 'refs/remotes/origin/';
    if (origin.startsWith(prefix) && hasLocalBranch(origin.slice(prefix.length))) {
      return origin.slice(prefix.length);
    }
    return null;
  }
  const candidates = ['main', 'master'].filter(hasLocalBranch);
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * 读取本地分支的既有 upstream。不会创建 upstream。
 *
 * 用 for-each-ref 的 %(upstream:remotename) / %(upstream:remoteref)，
 * 不用「最后一个斜杠」切分：remote 名本身可能含斜杠（origin/release/x），
 * 按斜杠切会把 remote 拆错。
 */
function readUpstream(branch) {
  const result = git(['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', `refs/heads/${branch}`], [0, 1]);
  if (result.code !== 0) return null;
  const raw = result.out.replace(/\r?\n$/, '');
  if (!raw) return null;
  const separator = raw.indexOf('\0');
  if (separator <= 0) return null;
  const remote = raw.slice(0, separator);
  const remoteRef = raw.slice(separator + 1);
  if (!remote || !remoteRef.startsWith('refs/heads/')) return null;
  const remoteBranch = remoteRef.slice('refs/heads/'.length);
  if (!remoteBranch) return null;
  return { remote, branch: remoteBranch, full: `${remote}/${remoteBranch}` };
}

/**
 * 读取 remote 的实际推送地址。
 *
 * 用 `git remote get-url --push --all` 取真实生效的地址：必须恰好一个。
 * 报告里只出现地址摘要，不出现地址本身，避免把凭据 URL 写进结果。
 */
function readRemotePlan(remote) {
  const mirror = git(['config', '--get', `remote.${remote}.mirror`], [0, 1]);
  if (mirror.code === 0 && /^(true|1|yes|on)$/i.test(mirror.out.trim())) {
    return { ok: false, reason: 'mirror_configured', detail: 'the remote is configured as a mirror' };
  }
  const urls = git(['remote', 'get-url', '--push', '--all', remote], [0, 1, 128]);
  const list = urls.code === 0 && urls.out.trim() ? urls.out.trim().split(/\r?\n/).filter(Boolean) : [];
  if (list.length === 0) {
    return { ok: false, reason: 'remote_not_configured', detail: 'the remote has no push URL configured' };
  }
  if (list.length > 1) {
    return { ok: false, reason: 'multiple_pushurl', detail: 'the remote resolves to more than one push URL' };
  }
  return { ok: true, url: list[0], digest: digestUrl(list[0]) };
}

/** 计算推送地址的摘要，用于把推送绑定到具体地址。 */
function digestUrl(url) {
  return createHash('sha256').update(url).digest('hex').slice(0, 16);
}

/**
 * 采集推送凭据（只读）。
 *
 * 输出仓库根、目标本地分支、remote、远端完整 ref 与推送地址摘要；
 * 不含地址本身，因此凭据可以落盘、可以进报告。
 */
function buildCredential(branch, requireRestore) {
  const repoRoot = text(['rev-parse', '--show-toplevel']);
  const upstream = readUpstream(branch);
  if (!upstream) {
    return { ok: false, stage: 'inspect', reason: 'no_upstream', detail: 'the branch has no upstream; upstream is never created here' };
  }
  const remotePlan = readRemotePlan(upstream.remote);
  if (!remotePlan.ok) {
    return { ok: false, stage: 'inspect', reason: remotePlan.reason, detail: remotePlan.detail };
  }
  return {
    ok: true,
    stage: 'inspect',
    repo_root: repoRoot,
    branch,
    remote: upstream.remote,
    remote_branch: upstream.branch,
    full_ref: `refs/heads/${upstream.branch}`,
    push_url_digest: remotePlan.digest,
    // 预检是否走携带路线。走携带路线时，推送必须带着本次合并的有效恢复结果。
    required: requireRestore === true,
  };
}

/** 构造推送命令：显式单 ref，源是已验证的合并 OID。 */
function pushArgs(remote, mergedOid, remoteBranch) {
  return [
    'push',
    '--porcelain',
    '--no-follow-tags',
    '--no-tags',
    '--recurse-submodules=no',
    remote,
    `${mergedOid}:refs/heads/${remoteBranch}`,
  ];
}

/**
 * 核对当前仓库状态与合并证据一致。
 * 返回 { ok, reason, detail }：ok=false 时 detail 说明差异。
 */
function verifyState(evidence) {
  const head = text(['rev-parse', 'HEAD']);
  if (head !== evidence.finalOid) {
    return { ok: false, reason: 'head_mismatch', detail: 'HEAD is not the merged commit' };
  }
  const branch = text(['symbolic-ref', '-q', 'HEAD']).replace(/^refs\/heads\//, '');
  if (branch !== evidence.target.name) {
    return { ok: false, reason: 'not_main_branch', detail: 'the current branch is not the merge target' };
  }
  const ancestor = git(['merge-base', '--is-ancestor', evidence.sourceOid, head], [0, 1, 128]);
  if (ancestor.code === 128) {
    return { ok: false, reason: 'source_not_present', detail: 'the merged source commit is not present in this repository' };
  }
  if (ancestor.code !== 0) {
    return { ok: false, reason: 'source_not_merged', detail: 'the merged source commit is not an ancestor of HEAD' };
  }
  return { ok: true, branch, head };
}

/** 工作区当前是否还有未提交改动（含未跟踪，不含忽略项）。 */
function worktreeDirty() {
  return git(['status', '--porcelain=v1', '--untracked-files=all']).out.trim() !== '';
}

/**
 * 核对脏工作区所依据的恢复结果。
 *
 * 规则：凭据声明需要恢复（携带路线）时，推送必须带着本次合并的有效恢复
 * 结果，无论工作区此刻是否干净——恢复被挡下时工作区可能已回到干净状态，
 * 这时更不能因为「看起来干净」就放行。凭据未声明需要恢复（干净路线）时，
 * 只在工作区仍有未提交改动的情况下要求恢复结果。
 *
 * 有效恢复结果的定义：state 是 restored、带恢复点 OID，且属于同一次合并
 * （合并 OID 相同）。空结果、旧结果、别的合并的结果一律拒绝。
 */
function checkRestore(options, evidence, credential) {
  const needsRestore = credential.required === true || worktreeDirty();
  if (!needsRestore) {
    return { ok: true, state: 'clean' };
  }
  if (!options.restoreEvidence) {
    return {
      ok: false,
      reason: 'restore_evidence_required',
      detail: credential.required === true
        ? 'the credential requires a restore result for this merge'
        : 'the working tree is still dirty; the restore result is required to justify the push',
    };
  }
  let restore;
  try {
    restore = JSON.parse(fs.readFileSync(options.restoreEvidence, 'utf8'));
  } catch (error) {
    return { ok: false, reason: 'restore_evidence_invalid', detail: `cannot read the restore result: ${error.message}` };
  }
  if (!restore || typeof restore !== 'object' || restore.state !== 'restored') {
    return { ok: false, reason: 'restore_evidence_invalid', detail: 'the restore result does not record a successful restore' };
  }
  if (typeof restore.backup !== 'string' || !restore.backup) {
    return { ok: false, reason: 'restore_evidence_invalid', detail: 'the restore result does not record a recovery point' };
  }
  if (restore.merged_head !== evidence.finalOid) {
    return { ok: false, reason: 'restore_stale', detail: 'the restore result belongs to another merge' };
  }
  return { ok: true, state: 'restored', restore };
}

/** 解析命令行参数。 */
function parseArgs(argv) {
  const options = {
    command: 'push',
    cwd: '.',
    evidence: null,
    credential: null,
    restoreEvidence: null,
    target: null,
    out: null,
    requireRestore: false,
    waitMs: DEFAULT_WAIT_MS,
    roundWaitMs: DEFAULT_ROUND_WAIT_MS,
  };
  const rest = argv.slice();
  if (rest[0] === 'inspect' || rest[0] === 'push') {
    options.command = rest.shift();
  }
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--cwd') { options.cwd = rest[++index]; continue; }
    if (arg === '--merge-evidence') { options.evidence = rest[++index]; continue; }
    if (arg === '--credential') { options.credential = rest[++index]; continue; }
    if (arg === '--restore-evidence') { options.restoreEvidence = rest[++index]; continue; }
    if (arg === '--target') { options.target = rest[++index]; continue; }
    if (arg === '--out') { options.out = rest[++index]; continue; }
    if (arg === '--require-restore') { options.requireRestore = true; continue; }
    if (arg === '--wait-ms') { options.waitMs = Number(rest[++index]); continue; }
    if (arg === '--round-wait-ms') { options.roundWaitMs = Number(rest[++index]); continue; }
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const USAGE = `usage: push_main.mjs inspect --cwd DIR [--target BRANCH] [--out FILE] [--require-restore]
       push_main.mjs push --cwd DIR --merge-evidence FILE --credential FILE
                        [--restore-evidence FILE] [--wait-ms N] [--round-wait-ms N]

Bind the push target before the merge, then push the verified Back merge result.

  inspect   只读：绑定本地主分支的 upstream 与唯一推送地址，输出不含地址的凭据
  push      按凭据推送已验证的 Back 合并结果

  --cwd DIR               repository directory (default: current directory)
  --target BRANCH         本地主分支（必须与本仓库解析结果一致，否则拒绝）
  --out FILE              write the credential to this file
  --require-restore       绑定「本次推送需要有效的恢复结果」；走携带路线时使用
  --merge-evidence FILE   back.mjs merge result JSON; binds the push to that merge
  --credential FILE       预检阶段采集的推送凭据；push 必须原样带回并比对
  --restore-evidence FILE carry.mjs restore result; required when the tree is dirty
  --wait-ms N             wait between attempts inside a round (default 10000)
  --round-wait-ms N       wait between rounds (default 25000)
`;

/** 准备仓库上下文：解析仓库根并拒绝 Git 环境覆盖。 */
function prepareRepo(options) {
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'].some((key) => process.env[key])) {
    return { ok: false, reason: 'git_env_override', detail: 'Git worktree/index overrides must be unset' };
  }
  cwd = path.resolve(options.cwd);
  try {
    cwd = text(['rev-parse', '--show-toplevel']);
  } catch (error) {
    return { ok: false, reason: 'not_a_repository', detail: error.message };
  }
  return { ok: true, repoRoot: cwd };
}

/** inspect 子命令：只读绑定推送目标。 */
function runInspect(options) {
  const prepared = prepareRepo(options);
  if (!prepared.ok) {
    return { payload: { ok: false, stage: 'inspect', reason: prepared.reason, detail: prepared.detail }, exitCode: 2 };
  }
  const mainBranch = resolveMainBranch();
  if (!mainBranch) {
    return {
      payload: { ok: false, stage: 'inspect', reason: 'main_branch_unresolved', detail: 'the local main branch cannot be resolved' },
      exitCode: 2,
    };
  }
  if (options.target && options.target !== mainBranch) {
    return {
      payload: {
        ok: false,
        stage: 'inspect',
        reason: 'not_main_branch',
        detail: 'the requested branch is not the local main branch of this repository',
      },
      exitCode: 2,
    };
  }
  const credential = buildCredential(mainBranch, options.requireRestore);
  if (!credential.ok) {
    return { payload: credential, exitCode: 2 };
  }
  if (options.out) {
    try {
      fs.writeFileSync(options.out, `${JSON.stringify(credential, null, 2)}\n`, 'utf8');
    } catch (error) {
      return {
        payload: { ok: false, stage: 'inspect', reason: 'credential_not_written', detail: error.message },
        exitCode: 2,
      };
    }
    credential.credential_written = true;
  }
  return { payload: credential, exitCode: 0 };
}

/** push 子命令：按凭据与合并证据推送。 */
function runPush(options) {
  if (!options.evidence) {
    return { payload: { ok: false, stage: 'precheck', reason: 'evidence_required', detail: 'the merge evidence is required' }, exitCode: 2 };
  }
  if (!options.credential) {
    return { payload: { ok: false, stage: 'precheck', reason: 'credential_required', detail: 'the push credential is required' }, exitCode: 2 };
  }
  let evidence;
  try {
    evidence = readEvidence(options.evidence);
  } catch (error) {
    return { payload: { ok: false, stage: 'precheck', reason: 'evidence_invalid', detail: error.message }, exitCode: 2 };
  }
  let credential;
  try {
    credential = readCredential(options.credential);
  } catch (error) {
    return { payload: { ok: false, stage: 'precheck', reason: 'credential_invalid', detail: error.message }, exitCode: 2 };
  }

  const prepared = prepareRepo(options);
  if (!prepared.ok) {
    return { payload: { ok: false, stage: 'precheck', reason: prepared.reason, detail: prepared.detail }, exitCode: 2 };
  }

  // 仓库身份：凭据、合并证据、当前仓库根必须指向同一个仓库。
  if (credential.repo_root !== prepared.repoRoot) {
    return {
      payload: { ok: false, stage: 'precheck', reason: 'repo_mismatch', detail: 'the credential was captured in another repository' },
      exitCode: 2,
    };
  }
  if (evidence.repoRoot !== prepared.repoRoot) {
    return {
      payload: { ok: false, stage: 'precheck', reason: 'evidence_repo_mismatch', detail: 'the merge evidence comes from another repository' },
      exitCode: 2,
    };
  }

  // 目标分支：必须是本仓库解析出的本地主分支，feature 不接受。
  const mainBranch = resolveMainBranch();
  if (!mainBranch) {
    return {
      payload: { ok: false, stage: 'precheck', reason: 'main_branch_unresolved', detail: 'the local main branch cannot be resolved' },
      exitCode: 2,
    };
  }
  if (credential.branch !== mainBranch) {
    return {
      payload: { ok: false, stage: 'precheck', reason: 'not_main_branch', detail: 'the credential is not bound to the local main branch' },
      exitCode: 2,
    };
  }
  if (evidence.target.name !== credential.branch) {
    return {
      payload: { ok: false, stage: 'precheck', reason: 'target_mismatch', detail: 'the merge target differs from the credential target' },
      exitCode: 2,
    };
  }

  const state = verifyState(evidence);
  if (!state.ok) {
    return { payload: { ok: false, stage: 'precheck', reason: state.reason, detail: state.detail }, exitCode: 2 };
  }

  const restore = checkRestore(options, evidence, credential);
  if (!restore.ok) {
    return { payload: { ok: false, stage: 'precheck', reason: restore.reason, detail: restore.detail }, exitCode: 2 };
  }

  // upstream 与推送地址：与预检凭据逐项比对，不重新决定目标。
  const upstream = readUpstream(credential.branch);
  if (!upstream) {
    return { payload: { ok: false, stage: 'precheck', reason: 'no_upstream', detail: 'the branch has no upstream; upstream is never created here' }, exitCode: 2 };
  }
  if (upstream.remote !== credential.remote || upstream.branch !== credential.remote_branch) {
    return {
      payload: { ok: false, stage: 'precheck', reason: 'upstream_drift', detail: 'the upstream differs from the captured credential' },
      exitCode: 2,
    };
  }
  const remotePlan = readRemotePlan(credential.remote);
  if (!remotePlan.ok) {
    return { payload: { ok: false, stage: 'precheck', reason: remotePlan.reason, detail: remotePlan.detail }, exitCode: 2 };
  }
  if (remotePlan.digest !== credential.push_url_digest) {
    return {
      payload: { ok: false, stage: 'precheck', reason: 'push_url_drift', detail: 'the push URL differs from the captured credential' },
      exitCode: 2,
    };
  }

  const args = pushArgs(credential.remote, state.head, credential.remote_branch);
  const attempts = [];
  let lastFailure = null;

  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    for (let attempt = 1; attempt <= ATTEMPTS_PER_ROUND; attempt += 1) {
      // 每次尝试前复核：仓库、本地主分支、合并后 OID、固定 upstream、推送地址
      // 都必须仍与预检凭据一致。漂移即停，不把新读到的目标当成新目标。
      const recheck = verifyState(evidence);
      if (!recheck.ok) {
        return {
          payload: {
            ok: false,
            stage: 'precheck',
            reason: recheck.reason,
            detail: recheck.detail,
            attempts,
            remote: credential.remote,
            branch: credential.branch,
            remote_branch: credential.remote_branch,
            head: state.head,
          },
          exitCode: 2,
        };
      }
      const currentUpstream = readUpstream(recheck.branch);
      if (!currentUpstream || currentUpstream.full !== `${credential.remote}/${credential.remote_branch}`) {
        return {
          payload: {
            ok: false,
            stage: 'precheck',
            reason: 'upstream_drift',
            detail: 'the upstream changed during the push',
            attempts,
            remote: credential.remote,
            branch: recheck.branch,
            remote_branch: credential.remote_branch,
            head: recheck.head,
          },
          exitCode: 2,
        };
      }
      const currentRemote = readRemotePlan(credential.remote);
      if (!currentRemote.ok || currentRemote.digest !== credential.push_url_digest) {
        return {
          payload: {
            ok: false,
            stage: 'precheck',
            reason: currentRemote.ok ? 'push_url_drift' : currentRemote.reason,
            detail: currentRemote.ok ? 'the push URL changed during the push' : currentRemote.detail,
            attempts,
            remote: credential.remote,
            branch: recheck.branch,
            remote_branch: credential.remote_branch,
            head: recheck.head,
          },
          exitCode: 2,
        };
      }

      const result = spawnSync('git', args, {
        cwd,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: 0 },
        maxBuffer: 32 * 1024 * 1024,
      });
      const stdout = result.stdout ? result.stdout.toString('utf8') : '';
      const stderr = result.stderr ? result.stderr.toString('utf8') : '';
      if (result.status === 0) {
        attempts.push({ round, attempt, ok: true, stderr: redact(stderr).trim() });
        return {
          payload: {
            ok: true,
            stage: 'pushed',
            reason: 'ok',
            remote: credential.remote,
            branch: credential.branch,
            remote_branch: credential.remote_branch,
            head: state.head,
            refspec: args[args.length - 1],
            push_url_digest: credential.push_url_digest,
            restore: restore.state,
            attempts,
          },
          exitCode: 0,
        };
      }

      const classification = classifyFailure(`${stderr}\n${stdout}`);
      attempts.push({ round, attempt, ok: false, code: classification.code, stderr: redact(stderr).trim() });
      lastFailure = classification;
      if (!classification.retriable) {
        return {
          payload: {
            ok: false,
            stage: 'push',
            reason: classification.code,
            detail: 'the push failed and is not retryable',
            remote: credential.remote,
            branch: credential.branch,
            remote_branch: credential.remote_branch,
            head: state.head,
            push_url_digest: credential.push_url_digest,
            restore: restore.state,
            attempts,
          },
          exitCode: 1,
        };
      }
      if (attempt < ATTEMPTS_PER_ROUND) sleepSync(options.waitMs);
    }
    if (round < MAX_ROUNDS) sleepSync(options.roundWaitMs);
  }

  return {
    payload: {
      ok: false,
      stage: 'push',
      reason: lastFailure?.code ?? 'network_error',
      detail: 'the network failure kept repeating after the allowed retries',
      remote: credential.remote,
      branch: credential.branch,
      remote_branch: credential.remote_branch,
      head: state.head,
      push_url_digest: credential.push_url_digest,
      restore: restore.state,
      attempts,
    },
    exitCode: 1,
  };
}

/** 主流程。返回 { payload, exitCode }。 */
export function run(options) {
  try {
    if (options.command === 'inspect') return runInspect(options);
    return runPush(options);
  } catch (error) {
    // 任何未预期的失败都给出结构化结果，不让调用方拿到空输出。
    return {
      payload: { ok: false, stage: options.command, reason: 'internal_error', detail: redact(error?.message ?? String(error)) },
      exitCode: 1,
    };
  }
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const { payload, exitCode } = run(options);
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  return exitCode;
}

// 作为脚本运行时执行 CLI；被 import 时只导出函数，不触发 CLI。
const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`${redact(error?.stack ?? error)}\n`);
      process.exitCode = 1;
    });
}
