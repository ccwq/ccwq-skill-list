/**
 * chief-of-staff 项目级双入口的离线安装模块。
 *
 * 职责边界：
 * - 只做「离线安装 + 冲突处理 + 双入口验收」，不建记忆库、不写根规则、不动全局安装。
 * - 本体来自随包快照（固定上游修订 + 完整清单 + 整体摘要），不联网、不升级、不改上游本体。
 * - 所有写入只落在项目内 `.agents/skills/chief-of-staff`（本体）与 `.claude/skills/chief-of-staff`（入口）。
 *
 * 安装说明：见 `references/chief-install.md`（计划 → 决策 → 执行与验收的三段式流程）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SKILL_NAME = 'chief-of-staff';
const MANIFEST_FILE = 'manifest.json';

/** 允许退化为复制的链接失败码：属于「系统不允许建链接」。 */
const LINK_PERMISSION_CODES = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS']);

/** 行尾归一：CRLF → LF（与溯源卡口径一致）。 */
export function normalizeText(content) {
  return Buffer.from(content.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
}

export function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * 整体摘要算法：按相对路径 UTF-8 字节升序，依次拼接
 * path + NUL + 十进制字节数 + NUL + 归一化内容，整体取 SHA-256。
 */
export function computeBundleDigest(files) {
  const sorted = [...files].sort((a, b) => (
    Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8'))
  ));
  const parts = [];
  for (const file of sorted) {
    const content = normalizeText(file.content);
    parts.push(
      Buffer.from(file.path, 'utf8'),
      Buffer.from([0]),
      Buffer.from(String(content.length), 'utf8'),
      Buffer.from([0]),
      content,
    );
  }
  return sha256(Buffer.concat(parts));
}

/** 读取随包快照的清单。 */
export function loadManifest(snapshotRoot) {
  const file = path.join(snapshotRoot, MANIFEST_FILE);
  if (!fs.existsSync(file)) throw new Error(`随包快照缺少清单：${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 递归列出目录内的相对路径（POSIX 分隔符）。 */
function listRelativeFiles(root, base = root) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(base, entry.name);
    if (entry.isDirectory()) out.push(...listRelativeFiles(root, full));
    else if (entry.isFile()) out.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/**
 * 校验随包快照：固定清单、整体摘要、许可声明与「无额外内容」。
 * 任何一项不符即 ok=false，由调用方停止安装。
 */
export function verifySnapshot({ snapshotRoot, manifest }) {
  const errors = [];
  const files = [];
  const expected = manifest.files.map((f) => f.storagePath || f.path);
  const licenseStorage = manifest.license.storagePath || manifest.license.file;
  const present = listRelativeFiles(snapshotRoot);
  const allowed = new Set([...expected, licenseStorage, MANIFEST_FILE]);

  for (const rel of present) {
    if (!allowed.has(rel)) errors.push(`快照含额外内容：${rel}`);
  }
  // 缺件报错同时点名「逻辑安装名」与「随包存放名」，便于排查又不暴露安装名歧义。
  for (const declared of manifest.files) {
    const storage = declared.storagePath || declared.path;
    if (!present.includes(storage)) {
      errors.push(`快照缺少文件：${declared.path}（随包存放为 ${storage}）`);
    }
  }
  if (!present.includes(licenseStorage)) {
    errors.push(`快照缺少许可文件：${manifest.license.file}（随包存放为 ${licenseStorage}）`);
  }

  const contents = [];
  for (const declared of manifest.files) {
    const storage = declared.storagePath || declared.path;
    const raw = readIfExists(path.join(snapshotRoot, storage));
    if (raw === null) {
      files.push({
        path: declared.path,
        present: false,
        bytes: 0,
        sha256: '',
        expectedSha256: declared.sha256,
      });
      continue;
    }
    const content = normalizeText(raw);
    const digest = sha256(content);
    if (content.length !== declared.bytes) {
      errors.push(`快照文件字节数不符：${declared.path}（期望 ${declared.bytes}，实际 ${content.length}）`);
    }
    if (digest !== declared.sha256) {
      errors.push(`快照文件摘要不符：${declared.path}（期望 ${declared.sha256}，实际 ${digest}）`);
    }
    files.push({
      path: declared.path,
      present: true,
      bytes: content.length,
      sha256: digest,
      expectedSha256: declared.sha256,
    });
    contents.push({ path: declared.path, content });
  }

  const digest = contents.length === manifest.files.length ? computeBundleDigest(contents) : null;
  if (digest && digest !== manifest.digest.value) {
    errors.push(`快照整体摘要不符：期望 ${manifest.digest.value}，实际 ${digest}`);
  }

  const licenseRaw = readIfExists(path.join(snapshotRoot, licenseStorage));
  const license = {
    present: licenseRaw !== null,
    copyright: manifest.license.copyright,
    expectedSha256: manifest.license.sha256,
    sha256: licenseRaw ? sha256(licenseRaw) : null,
  };
  if (licenseRaw) {
    if (licenseRaw.length !== manifest.license.bytes) {
      errors.push(`快照许可字节数不符：期望 ${manifest.license.bytes}，实际 ${licenseRaw.length}`);
    }
    if (license.sha256 !== manifest.license.sha256) {
      errors.push(`快照许可摘要不符：期望 ${manifest.license.sha256}，实际 ${license.sha256}`);
    }
  }

  return { ok: errors.length === 0, errors, digest, files, license };
}

/** 探测目标路径形态：缺失 / 实体目录 / 链接 / 普通文件。 */
export function inspectPath(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return { exists: false, kind: 'missing', resolvedPath: null };
  }
  if (stat.isSymbolicLink()) {
    let resolvedPath = null;
    try {
      resolvedPath = fs.realpathSync.native(target);
    } catch {
      resolvedPath = null;
    }
    return { exists: true, kind: 'link', resolvedPath };
  }
  if (stat.isDirectory()) return { exists: true, kind: 'dir', resolvedPath: null };
  return { exists: true, kind: 'file', resolvedPath: null };
}

/** 读取 frontmatter 的 name。 */
function readSkillName(skillText) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillText);
  const scope = match ? match[1] : '';
  const name = /^name:\s*(.+)$/m.exec(scope);
  return name ? name[1].trim() : null;
}

/** 检查 Remember 段 Wiki 约定是否兼容。 */
export function checkRememberContract(skillText, manifest) {
  const markers = manifest.rememberContract?.markers || [];
  const missing = markers
    .filter((marker) => !new RegExp(marker.pattern).test(skillText))
    .map((marker) => marker.label);
  return { ok: missing.length === 0, missing };
}

/** 最小行级差异（LCS），用于向用户展示分叉。 */
function diffLines(left, right) {
  const a = left.split('\n');
  const b = right.split('\n');
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const hunks = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    const removed = [];
    const added = [];
    while (i < a.length && j < b.length && a[i] !== b[j]) {
      if (table[i + 1][j] >= table[i][j + 1]) {
        removed.push(a[i]);
        i += 1;
      } else {
        added.push(b[j]);
        j += 1;
      }
    }
    hunks.push({ removed, added });
  }
  if (i < a.length) hunks.push({ removed: a.slice(i), added: [] });
  if (j < b.length) hunks.push({ removed: [], added: b.slice(j) });
  return hunks;
}

/**
 * 检查一个已安装目录相对快照的状态。
 * 返回逐文件状态、整体摘要、许可状态、名称与 Remember 兼容性。
 */
export function inspectInstallDir(dir, manifest, options = {}) {
  const { expectedContents = new Map() } = options;
  const files = [];
  const contents = [];
  for (const declared of manifest.files) {
    const raw = readIfExists(path.join(dir, declared.path));
    if (raw === null) {
      files.push({
        path: declared.path,
        status: 'missing',
        expectedSha256: declared.sha256,
        actualSha256: null,
      });
      continue;
    }
    const content = normalizeText(raw);
    const digest = sha256(content);
    const same = digest === declared.sha256;
    const entry = {
      path: declared.path,
      status: same ? 'same' : 'changed',
      expectedSha256: declared.sha256,
      actualSha256: digest,
      expectedBytes: declared.bytes,
      actualBytes: content.length,
    };
    const expected = expectedContents.get(declared.path);
    if (!same && expected && declared.path.endsWith('.md')) {
      entry.textDiff = diffLines(expected.toString('utf8'), content.toString('utf8'));
    }
    files.push(entry);
    contents.push({ path: declared.path, content });
  }

  const licenseRaw = readIfExists(path.join(dir, manifest.license.file));
  const license = {
    present: licenseRaw !== null,
    matches: licenseRaw ? sha256(licenseRaw) === manifest.license.sha256 : false,
    copyright: manifest.license.copyright,
  };

  const extra = listRelativeFiles(dir).filter((rel) => (
    !manifest.files.some((f) => f.path === rel) && rel !== manifest.license.file
  ));

  const digest = contents.length === manifest.files.length ? computeBundleDigest(contents) : null;
  const skillRaw = readIfExists(path.join(dir, 'SKILL.md'));
  const skillText = skillRaw ? skillRaw.toString('utf8') : '';
  const contract = checkRememberContract(skillText, manifest);
  const filesComplete = files.every((f) => f.status !== 'missing') && license.present;

  return {
    files,
    extra,
    digest,
    license,
    name: skillText ? readSkillName(skillText) : null,
    wikiCompatible: contract.ok,
    missingMarkers: contract.missing,
    filesComplete,
    contentMatchesSnapshot: digest !== null && digest === manifest.digest.value && license.matches,
  };
}

/** 从锁文件里查找能核实该副本来源的条目。 */
function findVerifiedSource(lockFiles, digest, manifest) {
  if (!digest) return null;
  for (const file of lockFiles) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    for (const [name, entry] of Object.entries(parsed.skills || {})) {
      if (name !== SKILL_NAME) continue;
      if (entry.computedHash !== digest) continue;
      if (!(manifest.trustedSources || []).includes(entry.source)) continue;
      return { source: entry.source, sourceType: entry.sourceType, lockFile: file };
    }
  }
  return null;
}

/** 比较两个路径是否指向同一位置（Windows 不区分大小写）。 */
export function samePath(a, b) {
  if (!a || !b) return false;
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '');
  const left = norm(a);
  const right = norm(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/** 取真实路径，取不到则回退原路径。 */
function realOrSelf(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/** 物理包含判定：目标的直接父目录解析后必须落在项目内。 */
function physicalParent(target) {
  let current = path.resolve(target);
  for (;;) {
    try {
      fs.lstatSync(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

/**
 * 判断写入目标的父目录是否物理落在项目内。
 * 父目录若是指向项目外的链接，返回错误描述；否则返回 null。
 */
export function containmentError(projectRoot, target) {
  const rootReal = path.resolve(realOrSelf(projectRoot));
  const ancestor = physicalParent(path.dirname(path.resolve(target)));
  const ancestorReal = path.resolve(realOrSelf(ancestor));
  if (ancestorReal === rootReal) return null;
  if (!ancestorReal.startsWith(rootReal + path.sep)) {
    return `目标父目录指向项目外：${target} → ${ancestorReal}`;
  }
  return null;
}

/**
 * 删除槽位内容。只允许删除链接与普通文件；
 * 实体目录一律拒绝，避免递归删除用户内容。
 */
function removeSlot(target) {
  const kind = inspectPath(target).kind;
  if (kind === 'missing') return;
  if (kind === 'dir') {
    const error = new Error(`拒绝递归删除实体目录：${target}`);
    error.code = 'EREFUSED';
    throw error;
  }
  if (kind === 'link') {
    try {
      fs.unlinkSync(target);
    } catch (error) {
      // Windows 的目录联接需用 rmdir 删除链接本身，链接目标的内容不受影响。
      if (error.code === 'EPERM' || error.code === 'EISDIR') {
        fs.rmdirSync(target);
        return;
      }
      throw error;
    }
    return;
  }
  fs.unlinkSync(target);
}

/** 槽位的物理状态指纹：形态 + 内容摘要。用于判断计划是否过期。 */
function slotFingerprint(target) {
  const info = inspectPath(target);
  if (info.kind === 'missing') return 'missing';
  if (info.kind === 'link') return `link:${info.resolvedPath || ''}`;
  if (info.kind === 'file') {
    const raw = readIfExists(target);
    return `file:${sha256(raw ?? Buffer.alloc(0))}`;
  }
  const parts = [];
  for (const rel of listRelativeFiles(target)) {
    const raw = readIfExists(path.join(target, rel));
    parts.push(`${rel}:${sha256(raw ?? Buffer.alloc(0))}`);
  }
  return `dir:${sha256(Buffer.from(parts.join('\n'), 'utf8'))}`;
}

/**
 * 项目现场指纹：两个槽位的物理状态。
 * 计划生成后现场若发生变化，执行阶段据此拒绝过期计划。
 */
function siteFingerprint(projectRoot) {
  const agentsPath = path.join(projectRoot, '.agents', 'skills', SKILL_NAME);
  const claudePath = path.join(projectRoot, '.claude', 'skills', SKILL_NAME);
  return `${slotFingerprint(agentsPath)}||${slotFingerprint(claudePath)}`;
}

/** 清单指纹：用于发现调用方在计划后改动了清单对象。 */
function manifestFingerprint(manifest) {
  return sha256(Buffer.from(JSON.stringify(manifest), 'utf8'));
}

/**
 * 每类冲突允许的决策。
 * 决策值必须显式落在这个白名单里；未知值一律拒绝，不落入任何分支。
 * 实体目录不提供 replace：替换实体目录意味着递归删除用户内容，风险不可接受。
 */
export const CONFLICT_DECISIONS = Object.freeze({
  'body-modified': ['keep', 'reject'],
  'body-link-elsewhere': ['replace', 'reject'],
  'body-invalid': ['replace', 'reject'],
  'entry-migration': ['migrate', 'reject'],
  'entry-modified': ['keep', 'reject'],
  'entry-link-elsewhere': ['replace', 'reject'],
  'entry-invalid': ['replace', 'reject'],
});
/** 生成安装计划：只读，不落盘。 */
export function planInstall({ projectRoot, snapshotRoot, manifest, lockFiles = [] }) {
  const snapshot = verifySnapshot({ snapshotRoot, manifest });
  const agentsPath = path.join(projectRoot, '.agents', 'skills', SKILL_NAME);
  const claudePath = path.join(projectRoot, '.claude', 'skills', SKILL_NAME);
  const body = inspectPath(agentsPath);
  const entry = inspectPath(claudePath);

  const expectedContents = new Map();
  for (const declared of manifest.files) {
    const raw = readIfExists(path.join(snapshotRoot, declared.storagePath || declared.path));
    if (raw) expectedContents.set(declared.path, normalizeText(raw));
  }

  const conflicts = [];
  const actions = [];
  const bodyState = { state: 'unknown', reuseReason: null, path: agentsPath, kind: body.kind };
  const entryState = { state: 'unknown', reuseReason: null, path: claudePath, kind: entry.kind };

  /** 冲突选项直接取自决策白名单，保证「能选的」与「能执行的」是同一份。 */
  const optionsFor = (kind) => [...(CONFLICT_DECISIONS[kind] || [])];

  // ---- 本体槽位（.agents） ----
  if (body.kind === 'missing') {
    bodyState.state = 'missing';
  } else if (body.kind === 'link') {
    conflicts.push({
      id: 'body-link-elsewhere',
      kind: 'body-link-elsewhere',
      path: agentsPath,
      options: optionsFor('body-link-elsewhere'),
      reason: '本体槽位是链接，指向项目外或非本体位置',
      resolvedPath: body.resolvedPath,
    });
    bodyState.state = 'conflict';
  } else if (body.kind === 'file') {
    conflicts.push({
      id: 'body-invalid',
      kind: 'body-invalid',
      path: agentsPath,
      options: optionsFor('body-invalid'),
      reason: '本体槽位被普通文件占用',
    });
    bodyState.state = 'conflict';
  } else {
    const inspect = inspectInstallDir(agentsPath, manifest, { expectedContents });
    const changed = inspect.files.filter((f) => f.status === 'changed');
    const missing = inspect.files.filter((f) => f.status === 'missing');
    if (changed.length > 0) {
      const verified = findVerifiedSource(lockFiles, inspect.digest, manifest);
      conflicts.push({
        id: 'body-modified',
        kind: 'body-modified',
        path: agentsPath,
        options: optionsFor('body-modified'),
        reason: '本体内容与随包快照不一致',
        diff: inspect.files,
        textDiff: inspect.files.find((f) => f.status === 'changed')?.textDiff || [],
        sourceGap: verified
          ? null
          : '来源缺口：锁文件中没有与该副本摘要匹配的可信来源条目',
        source: verified?.source || null,
        wikiCompatible: inspect.wikiCompatible,
        missingMarkers: inspect.missingMarkers,
      });
      bodyState.state = 'conflict';
    } else {
      bodyState.state = 'reuse';
      if (inspect.digest === manifest.digest.value) {
        bodyState.reuseReason = findVerifiedSource(lockFiles, inspect.digest, manifest)
          ? 'verified-source'
          : 'identical-digest';
      } else {
        bodyState.reuseReason = 'partial-content';
      }
      if (missing.length > 0 || !inspect.license.present) {
        actions.push({
          id: 'fill-body',
          kind: 'fill-body',
          path: agentsPath,
          requiresConfirmation: false,
          description: '只补齐本体缺失的文件与许可声明，不覆盖已有内容',
        });
      }
    }
  }

  // ---- 入口槽位（.claude） ----
  if (entry.kind === 'missing') {
    entryState.state = 'missing';
  } else if (entry.kind === 'link') {
    if (body.kind === 'dir' && samePath(entry.resolvedPath, realOrSelf(agentsPath))) {
      entryState.state = 'reuse';
      entryState.reuseReason = 'linked-to-body';
    } else {
      conflicts.push({
        id: 'entry-link-elsewhere',
        kind: 'entry-link-elsewhere',
        path: claudePath,
        options: optionsFor('entry-link-elsewhere'),
        reason: '入口是链接，但未指向项目内本体',
        resolvedPath: entry.resolvedPath,
      });
      entryState.state = 'conflict';
    }
  } else if (entry.kind === 'file') {
    conflicts.push({
      id: 'entry-invalid',
      kind: 'entry-invalid',
      path: claudePath,
      options: optionsFor('entry-invalid'),
      reason: '入口槽位被普通文件占用',
    });
    entryState.state = 'conflict';
  } else {
    const inspect = inspectInstallDir(claudePath, manifest, { expectedContents });
    const changed = inspect.files.filter((f) => f.status === 'changed');
    const missing = inspect.files.filter((f) => f.status === 'missing');
    if (body.kind === 'missing' && bodyState.state !== 'conflict') {
      // 只有宿主侧实体目录：先出迁移计划，确认后才原样移动并补入口
      conflicts.push({
        id: 'entry-migration',
        kind: 'entry-migration',
        path: claudePath,
        target: agentsPath,
        options: optionsFor('entry-migration'),
        reason: '仅存在宿主侧实体目录，需要迁移为项目本体并补入口',
        diff: inspect.files,
        textDiff: inspect.files.find((f) => f.status === 'changed')?.textDiff || [],
        sourceGap: findVerifiedSource(lockFiles, inspect.digest, manifest)
          ? null
          : '来源缺口：锁文件中没有与该副本摘要匹配的可信来源条目',
        wikiCompatible: inspect.wikiCompatible,
        missingMarkers: inspect.missingMarkers,
      });
      entryState.state = 'conflict';
      // 本体内容由迁移提供，不再从快照新建本体（否则会与迁移目标冲突）。
      bodyState.state = 'pending-migration';
      bodyState.reuseReason = 'migrate-existing';
      actions.push({
        id: 'migrate-entry',
        kind: 'migrate-entry',
        path: claudePath,
        target: agentsPath,
        requiresConfirmation: true,
        description: '把宿主侧实体目录原样移动为项目本体，再建立入口链接',
      });
    } else if (changed.length > 0) {
      conflicts.push({
        id: 'entry-modified',
        kind: 'entry-modified',
        path: claudePath,
        options: optionsFor('entry-modified'),
        reason: '入口实体副本与本体内容不一致（分叉）',
        diff: inspect.files,
        textDiff: inspect.files.find((f) => f.status === 'changed')?.textDiff || [],
        sourceGap: findVerifiedSource(lockFiles, inspect.digest, manifest)
          ? null
          : '来源缺口：锁文件中没有与该副本摘要匹配的可信来源条目',
        wikiCompatible: inspect.wikiCompatible,
        missingMarkers: inspect.missingMarkers,
      });
      entryState.state = 'conflict';
    } else if (missing.length > 0 || !inspect.license.present) {
      entryState.state = 'reuse';
      entryState.reuseReason = 'partial-content';
      actions.push({
        id: 'fill-entry',
        kind: 'fill-entry',
        path: claudePath,
        requiresConfirmation: false,
        description: '只补齐入口副本缺失的文件与许可声明',
      });
    } else {
      // 相同副本：复用，不强制改回链接
      entryState.state = 'reuse';
      entryState.reuseReason = 'identical-copy';
    }
  }

  if (bodyState.state === 'missing') {
    actions.unshift({
      id: 'create-body',
      kind: 'create-body',
      path: agentsPath,
      requiresConfirmation: false,
      description: '把随包快照写入项目本体槽位',
    });
  }
  if (entryState.state === 'missing') {
    actions.push({
      id: 'create-entry',
      kind: 'create-entry',
      path: claudePath,
      requiresConfirmation: false,
      description: '建立宿主入口，优先链接到项目内本体',
    });
  }

  return {
    version: 1,
    projectRoot,
    agentsPath,
    claudePath,
    snapshotRoot,
    manifest,
    snapshot: { ok: snapshot.ok, errors: snapshot.errors, digest: snapshot.digest },
    // 计划指纹：执行阶段据此发现「计划生成后现场/清单/快照被改动」。
    site: siteFingerprint(projectRoot),
    manifestFingerprint: manifestFingerprint(manifest),
    body: bodyState,
    entry: {
      ...entryState,
      linkStrategy: process.platform === 'win32' ? 'junction' : 'symlink',
    },
    conflicts,
    actions,
    blocked: snapshot.ok === false,
  };
}

/** 默认链接创建：Windows 用目录联接，其他平台用符号链接。 */
function defaultCreateLink(target, linkPath) {
  if (process.platform === 'win32') {
    fs.symlinkSync(path.resolve(target), linkPath, 'junction');
    return;
  }
  const relative = path.relative(path.dirname(linkPath), target);
  fs.symlinkSync(relative, linkPath, 'dir');
}

/** 把快照文件写入目标目录（只补缺，不覆盖已有内容）。 */
function fillDirectory(target, manifest, snapshotRoot) {
  const written = [];
  const targets = [
    ...manifest.files.map((f) => ({ logical: f.path, storage: f.storagePath || f.path })),
    { logical: manifest.license.file, storage: manifest.license.storagePath || manifest.license.file },
  ];
  for (const item of targets) {
    const dest = path.join(target, item.logical);
    if (fs.existsSync(dest)) continue;
    const source = path.join(snapshotRoot, item.storage);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      // 独占写：目标若在检查后被别人创建，直接报错而不是覆盖。
      fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    written.push(item.logical);
  }
  return written;
}

/**
 * 迁移：把宿主侧实体目录原样移动到本体槽位。
 * 跨设备（EXDEV）无法原子重命名时拒绝执行，不做「复制后递归删除」这类破坏性回退。
 */
function migrateDirectory(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    const refusal = new Error(
      `跨设备迁移不被支持，请手动把 ${from} 移动到 ${to}（不自动复制后删除源目录）`,
    );
    refusal.code = 'EREFUSED';
    throw refusal;
  }
}

/** 建立入口：优先链接，权限类失败才退化为完整复制。 */
function createEntry(bodyPath, entryPath, createLink) {
  fs.mkdirSync(path.dirname(entryPath), { recursive: true });
  if (fs.existsSync(entryPath)) {
    const error = new Error(`入口目标已存在，拒绝覆盖：${entryPath}`);
    error.code = 'EEXIST';
    throw error;
  }
  try {
    createLink(bodyPath, entryPath);
    return 'link';
  } catch (error) {
    if (!LINK_PERMISSION_CODES.has(error.code)) throw error;
    // 退化复制同样要求目标缺失，避免覆盖既有内容。
    fs.cpSync(bodyPath, entryPath, { recursive: true, force: false, errorOnExist: true });
    return 'copy';
  }
}

/** 把随包快照整体写入本体槽位（惰性存储名 → 逻辑安装名）。 */
function writeSnapshotBody(target, manifest, snapshotRoot) {
  fs.mkdirSync(target, { recursive: true });
  const targets = [
    ...manifest.files.map((f) => ({ logical: f.path, storage: f.storagePath || f.path })),
    { logical: manifest.license.file, storage: manifest.license.storagePath || manifest.license.file },
  ];
  for (const item of targets) {
    const dest = path.join(target, item.logical);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // 独占写：已存在即视为现场与计划不符，报错而不是静默覆盖。
    fs.copyFileSync(path.join(snapshotRoot, item.storage), dest, fs.constants.COPYFILE_EXCL);
  }
}

/**
 * 预检：在任何写入之前核对计划是否仍然成立、决策是否合法。
 * 任何一项不通过就整体放弃，本体与入口都不落地。
 */
function preflightPlan(plan, decisions) {
  const errors = [];
  const pending = [];

  // 1) 计划时的快照必须仍然完好且未变。
  const snapshot = verifySnapshot({ snapshotRoot: plan.snapshotRoot, manifest: plan.manifest });
  if (!snapshot.ok) {
    errors.push(`快照在计划后被改动：${snapshot.errors.join('；')}`);
  } else if (plan.snapshot.digest && snapshot.digest !== plan.snapshot.digest) {
    errors.push('快照摘要在计划后发生变化，拒绝执行');
  }

  // 2) 清单对象不得在计划后被改动。
  if (plan.manifestFingerprint && manifestFingerprint(plan.manifest) !== plan.manifestFingerprint) {
    errors.push('清单在计划后被改动，拒绝执行');
  }

  // 3) 项目现场必须与计划时一致（计划已过期则不执行）。
  if (plan.site && siteFingerprint(plan.projectRoot) !== plan.site) {
    errors.push('计划已过期：项目现场在计划后发生变化，请重新生成计划');
  }

  // 4) 写入目标必须物理落在项目内，父目录是链接指向项目外时拒绝。
  for (const target of [plan.agentsPath, plan.claudePath]) {
    const error = containmentError(plan.projectRoot, target);
    if (error) errors.push(error);
  }

  // 5) 每个冲突都要有落在白名单内的显式决策。
  for (const conflict of plan.conflicts) {
    const allowed = CONFLICT_DECISIONS[conflict.kind] || [];
    const decision = decisions[conflict.id];
    if (!decision) {
      pending.push(conflict.id);
      errors.push(`冲突未决（${conflict.id}），需要显式决策：${allowed.join(' / ') || '无'}`);
      continue;
    }
    if (!allowed.includes(decision)) {
      pending.push(conflict.id);
      errors.push(`非法决策（${conflict.id}）：${decision}，允许值：${allowed.join(' / ') || '无'}`);
      continue;
    }
    if (decision === 'reject') {
      pending.push(conflict.id);
      errors.push(`冲突被拒绝（${conflict.id}），本体与入口均不改动`);
      continue;
    }
    if (decision === 'keep' && conflict.wikiCompatible === false) {
      errors.push(
        `保留冲突目标（${conflict.id}）会与 Remember 约定不兼容（缺 ${(conflict.missingMarkers || []).join('、')}），不保留`,
      );
    }
  }

  // 6) 决策里出现的未知冲突标识一律报错，避免「决策名错配」被静默忽略。
  for (const key of Object.keys(decisions)) {
    if (!plan.conflicts.some((c) => c.id === key)) {
      errors.push(`决策指向不存在的冲突（${key}）`);
    }
  }

  return { ok: errors.length === 0, errors, pending };
}

/**
 * 执行计划。
 * decisions 形如 { 'entry-migration': 'migrate' }；
 * 缺省、非法值或 reject 一律在预检阶段被拒，本体与入口都不落地。
 */
export function applyPlan(plan, options = {}) {
  const { decisions = {}, createLink = defaultCreateLink, failAt = null } = options;
  const { manifest, snapshotRoot } = plan;
  const errors = [];
  const applied = [];
  const pending = [];

  if (!plan.snapshot.ok) {
    return {
      ok: false,
      applied,
      pending,
      errors: [...plan.snapshot.errors, '快照校验失败，未执行任何安装'],
      entryMode: null,
    };
  }

  // 预检阶段零写入：快照、清单、现场、目标包含性、决策合法性全部先行核对。
  const preflight = preflightPlan(plan, decisions);
  if (!preflight.ok) {
    return {
      ok: false,
      applied,
      pending: preflight.pending,
      errors: [...errors, ...preflight.errors],
      entryMode: null,
    };
  }

  const conflictOf = (kind) => plan.conflicts.find((c) => c.kind === kind);
  const decisionOf = (conflict) => decisions[conflict.id];
  const guard = (id) => {
    if (failAt && failAt === id) {
      const error = new Error(`模拟中断：${id}`);
      error.code = 'EFAILAT';
      throw error;
    }
  };

  try {
    // 1) 本体槽位
    const bodyConflict = conflictOf('body-modified')
      || conflictOf('body-link-elsewhere')
      || conflictOf('body-invalid');
    if (bodyConflict) {
      const decision = decisionOf(bodyConflict);
      if (decision === 'keep') {
        applied.push({ id: 'keep-body', kind: 'keep-body', status: 'kept' });
      } else {
        // 只允许删除链接或普通文件；实体目录在预检阶段就没有 replace 选项。
        guard('replace-body');
        removeSlot(plan.agentsPath);
        writeSnapshotBody(plan.agentsPath, manifest, snapshotRoot);
        applied.push({ id: 'replace-body', kind: 'replace-body', status: 'done' });
      }
    } else if (plan.body.state === 'missing') {
      guard('create-body');
      writeSnapshotBody(plan.agentsPath, manifest, snapshotRoot);
      applied.push({ id: 'create-body', kind: 'create-body', status: 'done' });
    } else if (plan.actions.some((a) => a.kind === 'fill-body')) {
      guard('fill-body');
      const written = fillDirectory(plan.agentsPath, manifest, snapshotRoot);
      applied.push({ id: 'fill-body', kind: 'fill-body', status: 'done', written });
    }

    // 2) 入口槽位
    const entryConflict = conflictOf('entry-migration')
      || conflictOf('entry-modified')
      || conflictOf('entry-link-elsewhere')
      || conflictOf('entry-invalid');
    let entryMode = null;
    if (entryConflict) {
      const decision = decisionOf(entryConflict);
      if (entryConflict.kind === 'entry-migration') {
        guard('migrate-entry');
        migrateDirectory(plan.claudePath, plan.agentsPath);
        applied.push({ id: 'migrate-entry', kind: 'migrate-entry', status: 'done' });
        guard('create-entry');
        entryMode = createEntry(plan.agentsPath, plan.claudePath, createLink);
        applied.push({ id: 'create-entry', kind: 'create-entry', status: 'done', mode: entryMode });
      } else if (entryConflict.kind === 'entry-modified') {
        // 实体副本只有 keep / reject 两种决策，没有 replace，因此不会递归删除用户目录。
        applied.push({ id: 'keep-entry', kind: 'keep-entry', status: 'kept' });
        entryMode = 'copy';
      } else {
        guard('replace-entry');
        removeSlot(plan.claudePath);
        guard('create-entry');
        entryMode = createEntry(plan.agentsPath, plan.claudePath, createLink);
        applied.push({ id: 'replace-entry', kind: 'replace-entry', status: 'done', mode: entryMode });
      }
    } else if (plan.actions.some((a) => a.kind === 'fill-entry')) {
      guard('fill-entry');
      const written = fillDirectory(plan.claudePath, manifest, snapshotRoot);
      applied.push({ id: 'fill-entry', kind: 'fill-entry', status: 'done', written });
      entryMode = 'copy';
    } else if (plan.actions.some((a) => a.kind === 'create-entry')) {
      guard('create-entry');
      entryMode = createEntry(plan.agentsPath, plan.claudePath, createLink);
      applied.push({ id: 'create-entry', kind: 'create-entry', status: 'done', mode: entryMode });
    } else if (plan.entry.state === 'reuse') {
      entryMode = plan.entry.reuseReason === 'linked-to-body' ? 'link' : 'copy';
    }

    return { ok: errors.length === 0, applied, pending, errors, entryMode };
  } catch (error) {
    errors.push(`${error.code || 'ERROR'}: ${error.message}`);
    return { ok: false, applied, pending, errors, entryMode: null };
  }
}

/** 验收双入口：名称、Remember 约定、许可与入口指向。 */
export function verifyInstall({ projectRoot, manifest }) {
  const errors = [];
  const agentsPath = path.join(projectRoot, '.agents', 'skills', SKILL_NAME);
  const claudePath = path.join(projectRoot, '.claude', 'skills', SKILL_NAME);

  const bodyInspect = inspectInstallDir(agentsPath, manifest);
  const entryInspect = inspectInstallDir(claudePath, manifest);
  const entryPath = inspectPath(claudePath);
  const bodyPath = inspectPath(agentsPath);

  let entryMode = 'missing';
  let resolvedPath = null;
  let insideProject = false;
  if (entryPath.kind === 'link') {
    entryMode = 'link';
    resolvedPath = entryPath.resolvedPath;
    const root = path.resolve(realOrSelf(projectRoot)) + path.sep;
    insideProject = Boolean(resolvedPath) && path.resolve(resolvedPath).startsWith(root);
    if (!insideProject) errors.push(`入口链接未指向项目内本体：${resolvedPath}`);
    else if (bodyPath.kind === 'dir' && !samePath(resolvedPath, realOrSelf(agentsPath))) {
      errors.push(`入口链接未指向本体槽位：${resolvedPath}`);
    }
  } else if (entryPath.kind === 'dir') {
    entryMode = 'copy';
  }

  const readEntrance = (label, inspect) => {
    if (inspect.name === null) {
      errors.push(`${label} 读不到 SKILL.md 名称`);
    } else if (inspect.name !== manifest.rememberContract.skillName) {
      errors.push(`${label} 名称不符：${inspect.name}`);
    }
    if (!inspect.wikiCompatible) {
      errors.push(`${label} Remember 约定不兼容，缺 ${inspect.missingMarkers.join('、')}`);
    }
    if (!inspect.license.present) {
      errors.push(`${label} 缺少许可声明 ${manifest.license.file}`);
    } else if (!inspect.license.matches) {
      errors.push(`${label} 许可声明与随包快照不一致`);
    }
  };
  readEntrance('本体', bodyInspect);
  if (entryMode !== 'missing') readEntrance('入口', entryInspect);
  if (entryMode === 'missing') errors.push('宿主入口不存在');

  return {
    ok: errors.length === 0,
    errors,
    entries: {
      body: {
        path: agentsPath,
        mode: bodyPath.kind === 'dir' ? 'copy' : bodyPath.kind,
        name: bodyInspect.name,
        wikiCompatible: bodyInspect.wikiCompatible,
        missingMarkers: bodyInspect.missingMarkers,
        license: bodyInspect.license,
        digest: bodyInspect.digest,
        contentMatchesSnapshot: bodyInspect.contentMatchesSnapshot,
        filesComplete: bodyInspect.filesComplete,
      },
      entry: {
        path: claudePath,
        mode: entryMode,
        resolvedPath,
        insideProject,
        name: entryInspect.name,
        wikiCompatible: entryInspect.wikiCompatible,
        missingMarkers: entryInspect.missingMarkers,
        license: entryInspect.license,
        digest: entryInspect.digest,
        contentMatchesSnapshot: entryInspect.contentMatchesSnapshot,
        filesComplete: entryInspect.filesComplete,
      },
    },
  };
}
