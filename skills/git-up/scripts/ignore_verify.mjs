#!/usr/bin/env node
/**
 * 校验被仓库内各级 .gitignore 命中、但仍处于 Git tracked 状态的路径。
 *
 * 契约：
 * - scan  : 只读扫描，输出候选清单（普通 / 风险 / submodule）。
 * - apply : 按用户确认结果执行取消跟踪，只改 Git 索引，不动工作区文件。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';

const USAGE = `usage: ignore_verify.mjs scan --cwd DIR
                ignore_verify.mjs apply --cwd DIR --decisions FILE

scan  只读列出被仓库内 .gitignore 命中但仍被跟踪的路径。
apply 按 decisions 文件（JSON）执行取消跟踪，只修改 Git 索引。
`;

/** 调用 git 并返回原始 Buffer 与退出码，不经过 shell。 */
function git(cwd, args, input) {
  const result = spawnSync('git', args, { cwd, input, encoding: 'buffer' });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr ?? Buffer.alloc(0) };
}

/** 调用 git 并要求成功，失败时抛出带 stderr 的错误。 */
function gitOk(cwd, args, input) {
  const result = git(cwd, args, input);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败（退出码 ${result.status}）：${result.stderr.toString('utf8').trim()}`);
  }
  return result.stdout.toString('utf8');
}

/** 按 NUL 切分 Buffer，丢弃末尾空元素，保留 UTF-8 解码后的路径原文。 */
function splitNul(buffer) {
  return buffer.toString('utf8').split('\0').filter((item) => item.length > 0);
}

/** 创建本进程独占的临时目录，用于空 exclude 文件等中间产物。 */
function makeTempDir() {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'git-up-iv-'));
}

/** 删除本进程创建的临时目录。 */
function removeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // 临时目录清理失败不覆盖主流程结果。
  }
}

/** 解析 `git ls-files -s -z`：<mode> <sha> <stage>\t<path>，返回 路径 -> 条目。 */
function parseIndexEntries(buffer) {
  const entries = new Map();
  for (const record of splitNul(buffer)) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    entries.set(record.slice(tab + 1), { mode: meta[0], sha: meta[1] });
  }
  return entries;
}

/** 解析 `git ls-tree -r -z HEAD`：<mode> <type> <sha>\t<path>，返回 路径 -> blob sha。 */
function parseTreeEntries(buffer) {
  const entries = new Map();
  for (const record of splitNul(buffer)) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    entries.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[2]);
  }
  return entries;
}

/** 解析 `git status --porcelain=v1 -z`：XY<空格>path，返回 路径 -> { index, worktree }。 */
function parseStatus(buffer) {
  const records = splitNul(buffer);
  const statuses = new Map();
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record.length < 4) continue;
    const index = record[0];
    const worktree = record[1];
    const target = record.slice(3);
    statuses.set(target, { index, worktree });
    // 重命名记录在 -z 下是两条字段，第二条是旧路径，需要跳过。
    if (index === 'R' || index === 'C') i += 1;
  }
  return statuses;
}

/** 解析 `git check-ignore -v --no-index --stdin -z` 的 4 字段分组输出。 */
function parseCheckIgnore(buffer) {
  const fields = splitNul(buffer);
  const matches = new Map();
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const target = fields[i + 3];
    if (!matches.has(target)) {
      matches.set(target, { source: fields[i], line: fields[i + 1], pattern: fields[i + 2] });
    }
  }
  return matches;
}

/** 工作区状态字符是否表示工作区相对索引有变化。 */
function worktreeChanged(code) {
  return code !== ' ' && code !== '?' && code !== '!';
}

/** 暂存区状态字符是否表示索引相对 HEAD 有变化。 */
function indexChanged(code) {
  return code !== ' ' && code !== '?';
}

/**
 * 扫描仓库内各级 .gitignore 命中且仍被跟踪的路径。
 *
 * 候选集合只以 `ls-files -i -c` 为准，`check-ignore` 只提供命中规则来源；
 * `.git/info/exclude` 与全局 core.excludesFile 通过空 `--exclude-from` 被排除。
 */
export function scan(cwd) {
  const repo = path.resolve(cwd);
  const tempDir = makeTempDir();
  try {
    const emptyExclude = path.join(tempDir, 'empty.exclude');
    fs.writeFileSync(emptyExclude, '', 'utf8');

    const candidates = splitNul(gitOk(repo, [
      'ls-files', '-i', '-c',
      `--exclude-from=${emptyExclude}`,
      '--exclude-per-directory=.gitignore',
      '-z',
    ]));

    const indexEntries = parseIndexEntries(git(repo, ['ls-files', '-s', '-z']).stdout);
    // 空仓库没有 HEAD，ls-tree 会失败，此时 HEAD 条目为空。
    const headTree = git(repo, ['ls-tree', '-r', '-z', 'HEAD']);
    const headEntries = headTree.status === 0 ? parseTreeEntries(headTree.stdout) : new Map();
    const statuses = parseStatus(git(repo, ['status', '--porcelain=v1', '-z']).stdout);

    const check = git(repo, ['check-ignore', '-v', '--no-index', '--stdin', '-z'], Buffer.from(candidates.join('\0'), 'utf8'));
    const ruleSources = parseCheckIgnore(check.stdout);

    const items = [];
    for (const target of candidates) {
      const indexEntry = indexEntries.get(target);
      const status = statuses.get(target) ?? { index: ' ', worktree: ' ' };
      const rule = ruleSources.get(target) ?? null;
      const isSubmodule = indexEntry?.mode === '160000';
      const staged = indexChanged(status.index);
      const worktree = worktreeChanged(status.worktree);
      const headSha = headEntries.get(target) ?? null;
      // staged 与 worktree 都变化，且索引内容不等于 HEAD（包括 HEAD 中不存在的新文件）时，
      // `git rm --cached` 需要单文件 `-f`。
      const needsForce = staged && worktree && (headSha === null || indexEntry.sha !== headSha);
      items.push({
        path: target,
        rule_source: rule?.source ?? null,
        rule_line: rule?.line ?? null,
        rule_pattern: rule?.pattern ?? null,
        index_status: status.index,
        worktree_status: status.worktree,
        category: isSubmodule ? 'submodule' : (staged || worktree ? 'risk' : 'normal'),
        needs_force: needsForce,
      });
    }
    return {
      repo,
      candidates: items,
      summary: {
        total: items.length,
        normal: items.filter((item) => item.category === 'normal').length,
        risk: items.filter((item) => item.category === 'risk').length,
        submodule: items.filter((item) => item.category === 'submodule').length,
      },
    };
  } finally {
    removeTempDir(tempDir);
  }
}

/** 构造 literal pathspec 文本，避免 `[`、`*` 等被当作通配符。 */
function literalPathspec(target) {
  return `:(literal)${target}`;
}

/**
 * 执行一次取消跟踪。普通候选整体是一个单元；风险候选逐文件执行。
 *
 * 强制取消跟踪（-f）只在扫描结果标记该文件 needs_force 时允许，
 * 且调用方须确保该文件已由用户作为风险候选逐文件明确确认。
 * 判定不依赖 Git stderr 的英文文案。
 */
function untrack(cwd, targets, { allowForce }) {
  const results = [];
  for (const target of targets) {
    const plain = git(cwd, ['rm', '--cached', '--', literalPathspec(target)]);
    if (plain.status === 0) {
      results.push({ path: target, ok: true, forced: false });
      continue;
    }
    if (allowForce) {
      const forced = git(cwd, ['rm', '--cached', '-f', '--', literalPathspec(target)]);
      if (forced.status === 0) {
        results.push({ path: target, ok: true, forced: true });
        continue;
      }
      results.push({ path: target, ok: false, forced: true, error: forced.stderr.toString('utf8').trim() });
      continue;
    }
    results.push({ path: target, ok: false, forced: false, error: plain.stderr.toString('utf8').trim() });
  }
  return results;
}

/**
 * 按确认结果执行取消跟踪。
 *
 * decisions 文件为 JSON：`{ "normal": [...], "risk": [...] }`。
 * - normal 只接受扫描分类为 normal 的路径（一次批量确认的单元）。
 * - risk 只接受扫描分类为 risk 的路径（逐文件确认的单元）。
 * - 未出现在确认清单中的候选一律视为用户跳过，不做任何 Git 操作。
 * - submodule 一律跳过，不取消跟踪。
 */
export function apply(cwd, decisions) {
  const repo = path.resolve(cwd);
  const scanned = scan(repo);
  const known = new Map(scanned.candidates.map((item) => [item.path, item]));
  const normal = Array.isArray(decisions.normal) ? decisions.normal : [];
  const risk = Array.isArray(decisions.risk) ? decisions.risk : [];

  const normalTargets = [];
  const riskTargets = [];
  const rejected = [];
  const submoduleSkipped = scanned.candidates
    .filter((item) => item.category === 'submodule')
    .map((item) => item.path);
  const confirmed = new Set();

  /** 按确认清单的粒度校验路径，粒度不符即拒绝。 */
  const collect = (targets, expectedCategory) => {
    for (const target of targets) {
      const item = known.get(target);
      if (!item) {
        rejected.push({ path: target, reason: '不在扫描候选中' });
        continue;
      }
      if (item.category === 'submodule') {
        continue;
      }
      if (item.category !== expectedCategory) {
        rejected.push({ path: target, reason: `确认粒度不符：分类为 ${item.category}，不能按 ${expectedCategory} 确认` });
        continue;
      }
      confirmed.add(target);
      if (expectedCategory === 'normal') normalTargets.push(target);
      else riskTargets.push(target);
    }
  };
  collect(normal, 'normal');
  collect(risk, 'risk');

  // 未被确认的候选：用户跳过，不触碰索引。
  const skipped = scanned.candidates
    .filter((item) => item.category !== 'submodule' && !confirmed.has(item.path))
    .map((item) => item.path);

  const results = [];
  // 普通候选是一个批量确认与执行单元；批量失败时整体记为失败，不拆成逐文件写操作。
  if (normalTargets.length > 0) {
    const tempDir = makeTempDir();
    try {
      const listFile = path.join(tempDir, 'normal.pathspec');
      fs.writeFileSync(listFile, normalTargets.map((target) => `${literalPathspec(target)}\0`).join(''), 'utf8');
      const batch = git(repo, ['rm', '--cached', `--pathspec-from-file=${listFile}`, '--pathspec-file-nul']);
      if (batch.status === 0) {
        for (const target of normalTargets) results.push({ path: target, ok: true, forced: false });
      } else {
        const error = batch.stderr.toString('utf8').trim();
        for (const target of normalTargets) results.push({ path: target, ok: false, forced: false, error });
      }
    } finally {
      removeTempDir(tempDir);
    }
  }

  // 风险候选逐文件执行，互不影响。强制取消跟踪只对 needs_force 且已确认的文件放行。
  for (const target of riskTargets) {
    const item = known.get(target);
    results.push(...untrack(repo, [target], { allowForce: item.needs_force === true }));
  }

  const untracked = results.filter((item) => item.ok).map((item) => item.path);
  const failed = results.filter((item) => !item.ok).map((item) => ({ path: item.path, error: item.error }));
  const forced = results.filter((item) => item.ok && item.forced).map((item) => item.path);

  return {
    ok: failed.length === 0,
    repo,
    untracked,
    forced,
    failed,
    skipped,
    submodule_skipped: submoduleSkipped,
    rejected,
    summary: {
      untracked: untracked.length,
      forced: forced.length,
      failed: failed.length,
      skipped: skipped.length,
      submodule_skipped: submoduleSkipped.length,
      rejected: rejected.length,
    },
  };
}

/** 解析命令行参数。 */
function parseArgs(argv) {
  const options = { mode: null, cwd: '.', decisions: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cwd') {
      options.cwd = argv[i + 1];
      i += 1;
    } else if (arg === '--decisions') {
      options.decisions = argv[i + 1];
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === 'scan' || arg === 'apply') {
      options.mode = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(USAGE);
    process.exitCode = 0;
  } else if (!options.mode) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
  } else if (options.mode === 'scan') {
    process.stdout.write(`${JSON.stringify(scan(options.cwd), null, 2)}\n`);
    process.exitCode = 0;
  } else {
    if (!options.decisions) {
      process.stderr.write('apply 需要 --decisions FILE\n');
      process.exitCode = 2;
    } else {
      const decisions = JSON.parse(fs.readFileSync(options.decisions, 'utf8'));
      const result = apply(options.cwd, decisions);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exitCode = result.ok ? 0 : 1;
    }
  }
} catch (error) {
  process.stderr.write(`${error?.message ?? error}\n${USAGE}`);
  process.exitCode = 2;
}
