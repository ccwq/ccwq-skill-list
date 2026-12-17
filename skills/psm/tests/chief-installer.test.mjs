import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyPlan,
  loadManifest,
  planInstall,
  samePath,
  verifyInstall,
  verifySnapshot,
} from '../scripts/chief-installer.mjs';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const snapshotRoot = path.join(skillRoot, 'snapshot', 'chief-of-staff');
const manifest = loadManifest(snapshotRoot);

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-chief-'));
const cleanup = (dir) => fs.rmSync(dir, { recursive: true, force: true });

const agentsPath = (root) => path.join(root, '.agents', 'skills', 'chief-of-staff');
const claudePath = (root) => path.join(root, '.claude', 'skills', 'chief-of-staff');

/** 在隔离项目里造一个物理目录副本（内容取自随包快照，落盘为逻辑安装名）。 */
function seedCopy(dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const declared of manifest.files) {
    const src = path.join(snapshotRoot, declared.storagePath || declared.path);
    const out = path.join(dest, declared.path);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(src, out);
  }
  const licenseSrc = path.join(snapshotRoot, manifest.license.storagePath || manifest.license.file);
  fs.copyFileSync(licenseSrc, path.join(dest, manifest.license.file));
  return dest;
}

/** 造一个锁文件，把某份副本登记为可信来源。 */
function seedLock(dir, digest) {
  const file = path.join(dir, 'skills-lock.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 2,
    skills: {
      'chief-of-staff': {
        source: 'mattpocock/skills',
        sourceType: 'github',
        computedHash: digest,
        skillPath: 'skills/in-progress/chief-of-staff/SKILL.md',
      },
    },
  }, null, 2));
  return file;
}

/**
 * Given：随包快照按固定修订落盘
 * When：校验快照完整性与整体摘要
 * Then：清单两文件齐全、摘要等于溯源卡固定值、许可单独随附
 * 防回归：快照被替换为「最新版」或摘要算法漂移
 */
test('随包快照通过固定修订的完整清单与摘要校验', () => {
  const result = verifySnapshot({ snapshotRoot, manifest });
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.deepEqual(result.errors, []);
  assert.equal(result.digest, 'a429ec90dfd59d2fc00d1d6ebae34a315068856b5b4b64a9e2f6a1c9c86e7e0f');
  assert.deepEqual(result.files.map((f) => f.path).sort(), ['SKILL.md', 'agents/openai.yaml']);
  assert.equal(result.license.present, true);
  assert.equal(result.license.copyright, 'Copyright (c) 2026 Matt Pocock');
});

/**
 * Given：快照目录里某个文件被改动
 * When：校验快照
 * Then：校验失败并点名该文件，不联网替换、不放行安装
 * 防回归：篡改的快照被当作合法来源装进项目
 */
test('快照被篡改时校验失败并点名文件', () => {
  const dir = temp();
  try {
    const copy = path.join(dir, 'chief-of-staff');
    fs.cpSync(snapshotRoot, copy, { recursive: true });
    fs.writeFileSync(path.join(copy, 'upstream', 'chief-of-staff-body.md'), 'tampered\n');
    const result = verifySnapshot({ snapshotRoot: copy, manifest });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('SKILL.md')), result.errors.join('\n'));
    assert.ok(result.errors.some((e) => e.includes('摘要不符')), result.errors.join('\n'));
  } finally {
    cleanup(dir);
  }
});

/**
 * Given：快照缺少清单内的文件
 * When：校验快照
 * Then：校验失败并报缺失，安装被阻断
 * 防回归：缺件快照被复制进项目
 */
test('快照缺失清单文件时校验失败', () => {
  const dir = temp();
  try {
    const copy = path.join(dir, 'chief-of-staff');
    fs.cpSync(snapshotRoot, copy, { recursive: true });
    fs.rmSync(path.join(copy, 'upstream', 'chief-of-staff-agents-openai.yaml'));
    const result = verifySnapshot({ snapshotRoot: copy, manifest });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('agents/openai.yaml')), result.errors.join('\n'));
  } finally {
    cleanup(dir);
  }
});

/**
 * Given：快照目录混入清单外的额外内容
 * When：校验快照
 * Then：校验失败并报额外文件
 * 防回归：夹带未声明内容随包分发
 */
test('快照含额外内容时校验失败', () => {
  const dir = temp();
  try {
    const copy = path.join(dir, 'chief-of-staff');
    fs.cpSync(snapshotRoot, copy, { recursive: true });
    fs.writeFileSync(path.join(copy, 'extra.md'), 'extra\n');
    const result = verifySnapshot({ snapshotRoot: copy, manifest });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes('extra.md')), result.errors.join('\n'));
  } finally {
    cleanup(dir);
  }
});

/**
 * Given：PSM 随包快照内置了上游 chief-of-staff 本体
 * When：递归扫描整个技能目录里的 SKILL.md
 * Then：除技能自身顶层 SKILL.md 外没有第二份；快照以惰性名存放，安装时才还原逻辑名
 * 防回归：随包快照被宿主或递归安装器发现为独立顶层 skill
 */
test('随包快照不会被递归发现为独立 skill', () => {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'SKILL.md') found.push(path.relative(skillRoot, full).split(path.sep).join('/'));
    }
  };
  walk(skillRoot);
  assert.deepEqual(found, ['SKILL.md']);
  for (const declared of manifest.files) {
    assert.ok(
      declared.storagePath && declared.storagePath !== declared.path,
      `${declared.path} 应以惰性名存放`,
    );
  }
});

/**
 * Given：随包快照记录了 LICENSE 的来源与许可信息
 * When：读取清单并核对随包许可文件
 * Then：声明 MIT 与原版权，且许可文件字节与清单摘要一致
 * 防回归：分发包漏掉许可声明或换成非上游文本
 */
test('随包许可声明可核对来源与字节', () => {
  assert.equal(manifest.license.spdx, 'MIT');
  assert.equal(manifest.license.copyright, 'Copyright (c) 2026 Matt Pocock');
  assert.equal(manifest.license.revision, manifest.source.revision);
  assert.match(manifest.license.sourceUrl, /742afa6b936d17c8dcc790748840e4992edd42fa/);
  const licenseFile = path.join(snapshotRoot, manifest.license.storagePath || manifest.license.file);
  const raw = fs.readFileSync(licenseFile);
  assert.equal(raw.length, manifest.license.bytes);
  assert.equal(
    crypto.createHash('sha256').update(raw).digest('hex'),
    manifest.license.sha256,
  );
  assert.match(raw.toString('utf8'), /^MIT License/);
  assert.match(raw.toString('utf8'), /Copyright \(c\) 2026 Matt Pocock/);
});

/**
 * Given：隔离项目里尚无任何 chief-of-staff 入口
 * When：先只读列冲突再执行安装
 * Then：本体落在 .agents，.claude 指向项目内本体，两入口都能读到正确名称与 Remember 约定
 * 防回归：入口写错位置、指向项目外、或只建其一
 */
test('离线首次安装建立本体与宿主入口', () => {
  const projectRoot = temp();
  try {
    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    assert.equal(plan.snapshot.ok, true, plan.snapshot.errors.join('\n'));
    assert.deepEqual(plan.conflicts, []);
    assert.ok(!fs.existsSync(agentsPath(projectRoot)), '只读计划不应落盘');

    const applied = applyPlan(plan, {});
    assert.equal(applied.ok, true, applied.errors.join('\n'));
    assert.equal(fs.existsSync(path.join(agentsPath(projectRoot), 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(agentsPath(projectRoot), 'LICENSE')), true);
    assert.equal(fs.existsSync(path.join(claudePath(projectRoot), 'agents', 'openai.yaml')), true);

    const report = verifyInstall({ projectRoot, manifest });
    assert.equal(report.ok, true, JSON.stringify(report, null, 2));
    assert.equal(report.entries.entry.mode, 'link');
    assert.ok(
      samePath(report.entries.entry.resolvedPath, fs.realpathSync.native(agentsPath(projectRoot))),
      `入口应指向项目内本体：${report.entries.entry.resolvedPath}`,
    );
    assert.ok(report.entries.entry.insideProject);
    assert.equal(report.entries.entry.name, 'chief-of-staff');
    assert.equal(report.entries.entry.wikiCompatible, true);
    assert.equal(report.entries.body.name, 'chief-of-staff');
    assert.equal(report.entries.body.wikiCompatible, true);
  } finally {
    cleanup(projectRoot);
  }
});

/**
 * Given：宿主入口已存在且指向项目内本体的链接
 * When：再次生成安装计划
 * Then：判定为复用，不产生任何写入动作
 * 防回归：重跑反复重建入口或强制改回链接
 */
test('已有指向本体的链接时计划为复用且无动作', () => {
  const projectRoot = temp();
  try {
    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    applyPlan(plan, {});
    const again = planInstall({ projectRoot, snapshotRoot, manifest });
    assert.deepEqual(again.conflicts, []);
    assert.deepEqual(again.actions, []);
    assert.equal(again.entry.state, 'reuse');
    assert.equal(again.entry.reuseReason, 'linked-to-body');
  } finally {
    cleanup(projectRoot);
  }
});

/**
 * Given：宿主侧只有 .claude 实体目录（内容为同版副本）
 * When：生成安装计划
 * Then：列出迁移计划且不落盘；未确认不改动，确认后原样移动并补上入口链接
 * 防回归：迁移未经确认，或迁移时改写用户内容
 */
test('仅有宿主侧实体目录时先出迁移计划并需确认', () => {
  const projectRoot = temp();
  try {
    seedCopy(claudePath(projectRoot));
    const before = fs.readFileSync(path.join(claudePath(projectRoot), 'SKILL.md'), 'utf8');

    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    assert.equal(plan.conflicts.length, 1);
    assert.equal(plan.conflicts[0].kind, 'entry-migration');
    assert.deepEqual(plan.conflicts[0].options, ['migrate', 'reject']);
    assert.equal(fs.existsSync(agentsPath(projectRoot)), false, '计划阶段不应落盘');

    const declined = applyPlan(plan, {});
    assert.equal(declined.ok, false);
    assert.equal(fs.existsSync(agentsPath(projectRoot)), false, '拒绝后不应迁移');
    assert.equal(fs.existsSync(claudePath(projectRoot)), true, '拒绝后不应删除原目录');

    const confirmed = applyPlan(plan, { decisions: { 'entry-migration': 'migrate' } });
    assert.equal(confirmed.ok, true, confirmed.errors.join('\n'));
    assert.equal(fs.existsSync(path.join(agentsPath(projectRoot), 'SKILL.md')), true);
    assert.equal(
      fs.readFileSync(path.join(agentsPath(projectRoot), 'SKILL.md'), 'utf8'),
      before,
      '迁移应原样保留内容',
    );
    const report = verifyInstall({ projectRoot, manifest });
    assert.equal(report.ok, true, JSON.stringify(report, null, 2));
    assert.equal(report.entries.entry.mode, 'link');
  } finally {
    cleanup(projectRoot);
  }
});

/**
 * Given：宿主侧实体副本与本体摘要一致但缺少许可文件
 * When：锁文件登记该副本来源可信且 Remember 约定兼容
 * Then：优先复用，只补缺项（许可），不覆盖已有内容
 * 防回归：已核实来源被当成「来源不明」而重装，或顺手覆盖用户文件
 */
test('已核实来源且摘要匹配的安装复用并只补缺项', () => {
  const projectRoot = temp();
  const lockDir = temp();
  try {
    seedCopy(agentsPath(projectRoot));
    fs.rmSync(path.join(agentsPath(projectRoot), 'LICENSE'));
    const lockFile = seedLock(lockDir, 'a429ec90dfd59d2fc00d1d6ebae34a315068856b5b4b64a9e2f6a1c9c86e7e0f');

    const plan = planInstall({ projectRoot, snapshotRoot, manifest, lockFiles: [lockFile] });
    assert.deepEqual(plan.conflicts, []);
    assert.equal(plan.body.state, 'reuse');
    assert.equal(plan.body.reuseReason, 'verified-source');
    assert.ok(plan.actions.some((a) => a.kind === 'fill-body'), '应只补缺项');
    assert.equal(plan.actions.some((a) => a.kind === 'create-body'), false, '不应重建本体');

    const applied = applyPlan(plan, {});
    assert.equal(applied.ok, true, applied.errors.join('\n'));
    assert.equal(fs.existsSync(path.join(agentsPath(projectRoot), 'LICENSE')), true);
    assert.equal(
      fs.readFileSync(path.join(agentsPath(projectRoot), 'SKILL.md'), 'utf8'),
      fs.readFileSync(path.join(snapshotRoot, 'upstream', 'chief-of-staff-body.md'), 'utf8'),
      '已有内容不应被覆盖',
    );
  } finally {
    cleanup(projectRoot);
    cleanup(lockDir);
  }
});

/**
 * Given：宿主侧实体副本内容与快照不同（分叉）
 * When：生成安装计划并分别以未确认、确认两种方式执行
 * Then：未确认时展示差异且不覆盖；确认保留时保留用户内容不自动升级
 * 防回归：分叉被静默覆盖，或差异不展示就动文件
 */
test('分叉副本展示差异且未确认不覆盖', () => {
  const projectRoot = temp();
  try {
    seedCopy(agentsPath(projectRoot));
    fs.appendFileSync(path.join(agentsPath(projectRoot), 'SKILL.md'), '\n本地补充\n');

    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    const conflict = plan.conflicts.find((c) => c.kind === 'body-modified');
    assert.ok(conflict, JSON.stringify(plan.conflicts));
    assert.ok(conflict.diff.some((d) => d.path === 'SKILL.md' && d.status === 'changed'));
    assert.ok(conflict.sourceGap, '应指出来源缺口');

    const declined = applyPlan(plan, {});
    assert.equal(declared_keep(declined), true);
    assert.equal(
      fs.readFileSync(path.join(agentsPath(projectRoot), 'SKILL.md'), 'utf8').includes('本地补充'),
      true,
      '未确认不应覆盖',
    );

    const kept = applyPlan(plan, { decisions: { 'body-modified': 'keep' } });
    assert.equal(kept.ok, true, kept.errors.join('\n'));
    assert.equal(
      fs.readFileSync(path.join(agentsPath(projectRoot), 'SKILL.md'), 'utf8').includes('本地补充'),
      true,
      '确认保留也不应自动升级或覆盖',
    );
  } finally {
    cleanup(projectRoot);
  }
});

/** 断言：未确认时该冲突仍挂起，且没有写入动作。 */
function declared_keep(result) {
  return result.pending.length > 0 && result.applied.length === 0;
}

/**
 * Given：系统不允许创建链接（权限类错误）且目标缺失
 * When：执行安装
 * Then：退化为完整复制，两入口内容一致且可验收
 * 防回归：链接不支持时安装直接失败，或只复制一半
 */
test('链接不被允许时退化为完整复制', () => {
  const projectRoot = temp();
  try {
    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    const denied = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    const applied = applyPlan(plan, {
      createLink: () => { throw denied; },
    });
    assert.equal(applied.ok, true, applied.errors.join('\n'));
    assert.equal(applied.entryMode, 'copy');

    const report = verifyInstall({ projectRoot, manifest });
    assert.equal(report.ok, true, JSON.stringify(report, null, 2));
    assert.equal(report.entries.entry.mode, 'copy');
    assert.equal(report.entries.entry.filesComplete, true);
  } finally {
    cleanup(projectRoot);
  }
});

/**
 * Given：创建链接失败但错误不是权限类
 * When：执行安装
 * Then：不触发复制覆盖，报错并保留成功部分
 * 防回归：把任意链接错误当成「系统不允许」而复制覆盖
 */
test('非权限类链接错误不触发复制覆盖', () => {
  const projectRoot = temp();
  try {
    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    const boom = Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
    const applied = applyPlan(plan, {
      createLink: () => { throw boom; },
    });
    assert.equal(applied.ok, false);
    assert.ok(applied.errors.some((e) => e.includes('EEXIST')), applied.errors.join('\n'));
    assert.equal(fs.existsSync(path.join(agentsPath(projectRoot), 'SKILL.md')), true, '成功部分应保留');
    assert.equal(fs.existsSync(claudePath(projectRoot)), false, '非权限错误不得复制出入口');
  } finally {
    cleanup(projectRoot);
  }
});

/**
 * Given：安装在中途失败（本体已建成、入口未建成）
 * When：重新计划并再次执行
 * Then：复核现场后只补缺项，不重建本体、不动其他位置
 * 防回归：重跑重复写入或丢弃已成功部分
 */
test('安装中断后重跑只补缺项', () => {
  const projectRoot = temp();
  try {
    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    const applied = applyPlan(plan, { failAt: 'create-entry' });
    assert.equal(applied.ok, false);
    assert.equal(fs.existsSync(path.join(agentsPath(projectRoot), 'SKILL.md')), true);
    assert.equal(fs.existsSync(claudePath(projectRoot)), false);

    const again = planInstall({ projectRoot, snapshotRoot, manifest });
    assert.deepEqual(again.conflicts, []);
    assert.deepEqual(again.actions.map((a) => a.kind), ['create-entry']);

    const second = applyPlan(again, {});
    assert.equal(second.ok, true, second.errors.join('\n'));
    const report = verifyInstall({ projectRoot, manifest });
    assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  } finally {
    cleanup(projectRoot);
  }
});

/**
 * Given：安装副本缺少许可声明
 * When：验收双入口
 * Then：验收失败并指出许可缺失
 * 防回归：分发包或安装副本漏掉 MIT 全文与版权声明
 */
test('安装副本缺许可时验收失败', () => {
  const projectRoot = temp();
  try {
    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    applyPlan(plan, {});
    fs.rmSync(path.join(agentsPath(projectRoot), 'LICENSE'));
    const report = verifyInstall({ projectRoot, manifest });
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.includes('LICENSE')), report.errors.join('\n'));
  } finally {
    cleanup(projectRoot);
  }
});

/**
 * Given：Windows 平台
 * When：生成安装计划
 * Then：入口链接策略为目录联接，非 Windows 为符号链接
 * 防回归：Windows 上退化成需要管理员权限的符号链接
 */
test('入口链接策略按平台选择', () => {
  const projectRoot = temp();
  try {
    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    assert.equal(plan.entry.linkStrategy, process.platform === 'win32' ? 'junction' : 'symlink');
  } finally {
    cleanup(projectRoot);
  }
});

/**
 * Given：入口槽位是指向项目外的链接、本体槽位缺失
 * When：执行安装且未给出该冲突的决策
 * Then：预检阶段即拒绝，两个槽位保持原样（本体不被创建、入口链接不被改动）
 * 防回归：本体先写入、随后入口决策被拒的半落地状态
 */
test('入口冲突未决时两个槽位均不落地', () => {
  const projectRoot = temp();
  const outside = temp();
  try {
    fs.mkdirSync(path.join(projectRoot, '.claude', 'skills'), { recursive: true });
    const linkPath = path.join(projectRoot, '.claude', 'skills', 'chief-of-staff');
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    const before = fs.realpathSync.native(linkPath);

    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    assert.ok(plan.conflicts.some((c) => c.kind === 'entry-link-elsewhere'), JSON.stringify(plan.conflicts));

    const applied = applyPlan(plan, {});
    assert.equal(applied.ok, false);
    assert.ok(applied.pending.length > 0);
    assert.deepEqual(applied.applied, []);
    assert.equal(fs.existsSync(agentsPath(projectRoot)), false, '本体不应被创建');
    assert.equal(fs.existsSync(path.join(projectRoot, '.agents', 'skills')), false, '本体父目录不应被创建');
    assert.equal(fs.realpathSync.native(linkPath), before, '入口链接不应被改动');
  } finally {
    cleanup(projectRoot);
    cleanup(outside);
  }
});

/**
 * Given：入口槽位是指向项目外的链接、本体槽位缺失
 * When：执行安装并显式拒绝该冲突
 * Then：两个槽位仍保持原样，本体不被创建
 * 防回归：显式拒绝后仍然先写本体
 */
test('显式拒绝入口冲突时两个槽位均不落地', () => {
  const projectRoot = temp();
  const outside = temp();
  try {
    fs.mkdirSync(path.join(projectRoot, '.claude', 'skills'), { recursive: true });
    fs.symlinkSync(outside, path.join(projectRoot, '.claude', 'skills', 'chief-of-staff'),
      process.platform === 'win32' ? 'junction' : 'dir');

    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    const applied = applyPlan(plan, { decisions: { 'entry-link-elsewhere': 'reject' } });
    assert.equal(applied.ok, false);
    assert.deepEqual(applied.applied, []);
    assert.equal(fs.existsSync(agentsPath(projectRoot)), false, '本体不应被创建');
  } finally {
    cleanup(projectRoot);
    cleanup(outside);
  }
});

/**
 * Given：计划生成后项目现场发生变化（本体槽位被新建）
 * When：执行该过期计划
 * Then：拒绝执行且不写入任何内容，提示计划已过期
 * 防回归：过期计划按旧现场覆盖新内容
 */
test('计划过期时拒绝执行且不写入', () => {
  const projectRoot = temp();
  try {
    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    fs.mkdirSync(agentsPath(projectRoot), { recursive: true });
    fs.writeFileSync(path.join(agentsPath(projectRoot), 'SKILL.md'), '现场后来出现\n');

    const applied = applyPlan(plan, {});
    assert.equal(applied.ok, false);
    assert.ok(applied.errors.some((e) => e.includes('过期')), applied.errors.join('\n'));
    assert.deepEqual(applied.applied, []);
    assert.equal(
      fs.readFileSync(path.join(agentsPath(projectRoot), 'SKILL.md'), 'utf8'),
      '现场后来出现\n',
      '过期计划不应改动现场',
    );
  } finally {
    cleanup(projectRoot);
  }
});

/**
 * Given：计划生成后随包快照内容被改动
 * When：执行该计划
 * Then：拒绝执行且不写入任何内容，提示快照已变化
 * 防回归：计划时校验过快照、执行时快照已被篡改仍照装
 */
test('快照在计划后被改动时拒绝执行且不写入', () => {
  const projectRoot = temp();
  const snapshotCopy = temp();
  try {
    fs.cpSync(snapshotRoot, snapshotCopy, { recursive: true });
    const plan = planInstall({ projectRoot, snapshotRoot: snapshotCopy, manifest });
    fs.writeFileSync(path.join(snapshotCopy, 'upstream', 'chief-of-staff-body.md'), 'tampered\n');

    const applied = applyPlan(plan, {});
    assert.equal(applied.ok, false);
    assert.ok(applied.errors.some((e) => e.includes('快照')), applied.errors.join('\n'));
    assert.deepEqual(applied.applied, []);
    assert.equal(fs.existsSync(agentsPath(projectRoot)), false, '本体不应被创建');
  } finally {
    cleanup(projectRoot);
    cleanup(snapshotCopy);
  }
});

/**
 * Given：项目的 .claude 目录是指向项目外的链接
 * When：执行安装
 * Then：拒绝执行且不在项目外写入任何内容，本体也不被创建
 * 防回归：链接父目录把安装写到项目外
 */
test('入口父目录指向项目外时拒绝执行且不写入', () => {
  const projectRoot = temp();
  const outside = temp();
  try {
    fs.symlinkSync(outside, path.join(projectRoot, '.claude'),
      process.platform === 'win32' ? 'junction' : 'dir');

    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    const applied = applyPlan(plan, {});
    assert.equal(applied.ok, false);
    assert.ok(applied.errors.some((e) => e.includes('项目外')), applied.errors.join('\n'));
    assert.deepEqual(applied.applied, []);
    assert.deepEqual(fs.readdirSync(outside), [], '项目外不应有写入');
    assert.equal(fs.existsSync(agentsPath(projectRoot)), false, '本体不应被创建');
  } finally {
    cleanup(projectRoot);
    cleanup(outside);
  }
});

/**
 * Given：入口冲突已识别
 * When：给出该冲突类型不允许的决策值
 * Then：拒绝执行且不写入任何内容，不把未知决策当作接受
 * 防回归：任意决策值落入替换分支触发递归删除
 */
test('非法决策值被拒绝且不写入', () => {
  const projectRoot = temp();
  const outside = temp();
  try {
    fs.mkdirSync(path.join(projectRoot, '.claude', 'skills'), { recursive: true });
    fs.symlinkSync(outside, path.join(projectRoot, '.claude', 'skills', 'chief-of-staff'),
      process.platform === 'win32' ? 'junction' : 'dir');

    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    const applied = applyPlan(plan, { decisions: { 'entry-link-elsewhere': 'accept' } });
    assert.equal(applied.ok, false);
    assert.ok(applied.errors.some((e) => e.includes('决策')), applied.errors.join('\n'));
    assert.deepEqual(applied.applied, []);
    assert.equal(fs.existsSync(agentsPath(projectRoot)), false, '本体不应被创建');
    assert.equal(fs.existsSync(outside), true);
  } finally {
    cleanup(projectRoot);
    cleanup(outside);
  }
});

/**
 * Given：本体槽位是指向项目外目录的链接
 * When：显式给出 replace 决策后执行
 * Then：链接本身被摘除、本体按快照写入项目内，链接指向的目录内容不受影响
 * 防回归：删除链接时连带删掉链接目标的内容
 */
test('替换链接占位的本体槽位时不触碰链接目标', () => {
  const projectRoot = temp();
  const outside = temp();
  try {
    fs.mkdirSync(path.join(projectRoot, '.agents', 'skills'), { recursive: true });
    fs.symlinkSync(outside, agentsPath(projectRoot),
      process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(path.join(outside, 'user-note.txt'), '用户在别处的内容\n');

    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    const conflict = plan.conflicts.find((c) => c.kind === 'body-link-elsewhere');
    assert.ok(conflict, JSON.stringify(plan.conflicts));
    assert.deepEqual(conflict.options, ['replace', 'reject']);

    const applied = applyPlan(plan, { decisions: { 'body-link-elsewhere': 'replace' } });
    assert.equal(applied.ok, true, applied.errors.join('\n'));
    assert.equal(fs.lstatSync(agentsPath(projectRoot)).isSymbolicLink(), false, '链接应被摘除');
    assert.equal(
      fs.readFileSync(path.join(agentsPath(projectRoot), 'SKILL.md'), 'utf8'),
      fs.readFileSync(path.join(snapshotRoot, 'upstream', 'chief-of-staff-body.md'), 'utf8'),
      '本体应写入快照内容',
    );
    assert.equal(
      fs.readFileSync(path.join(outside, 'user-note.txt'), 'utf8'),
      '用户在别处的内容\n',
      '链接目标内容不应受影响',
    );
  } finally {
    cleanup(projectRoot);
    cleanup(outside);
  }
});

/**
 * Given：入口是内容分叉的实体副本
 * When：给出「替换该实体目录」的决策
 * Then：拒绝执行，用户副本逐字节保留，不做递归删除
 * 防回归：以替换为名递归删除用户目录
 */
test('替换实体目录的决策被拒绝且副本保留', () => {
  const projectRoot = temp();
  try {
    // 本体与入口都存在、入口是内容分叉的实体副本，才走 entry-modified 分支。
    seedCopy(agentsPath(projectRoot));
    seedCopy(claudePath(projectRoot));
    fs.appendFileSync(path.join(claudePath(projectRoot), 'SKILL.md'), '\n本地补充\n');
    const before = fs.readFileSync(path.join(claudePath(projectRoot), 'SKILL.md'), 'utf8');

    const plan = planInstall({ projectRoot, snapshotRoot, manifest });
    const conflict = plan.conflicts.find((c) => c.kind === 'entry-modified');
    assert.ok(conflict, JSON.stringify(plan.conflicts));
    assert.equal(conflict.options.includes('replace'), false, '实体目录不应提供 replace 选项');

    const applied = applyPlan(plan, { decisions: { 'entry-modified': 'replace' } });
    assert.equal(applied.ok, false);
    assert.deepEqual(applied.applied, []);
    assert.equal(
      fs.readFileSync(path.join(claudePath(projectRoot), 'SKILL.md'), 'utf8'),
      before,
      '用户副本不应被改动',
    );
  } finally {
    cleanup(projectRoot);
  }
});
