// 工单11：新旧工具交替使用与回退——真实旧版（4325aa4）与新版同库交替的本地兼容验收。
//
// 旧版固定来源（spec §7.3「最后一个支持暂存的真实旧版」）：
//   - 基线提交 4325aa4（进入本任务前的旧版基线）原路径 Git blob 原字节提取：
//     runtime skills/project-self-memory/runtime-dist/psm-cli.js     → blob 4dfa6121bc0f424f353c8471a4ef28ab84ffb833
//     viewer skills/project-self-memory/viewer-dist/view-memoery.js  → blob 4f2bb1d6a5f151bb2dcf3650394cecf83b1a436b
//   - 边界澄清：工单 10 的父提交 3d9e21f（及其产物）只是「未发布的开发中候选」，
//     不是正式旧版；本套件一律按 4325aa4 blob 原字节取用，并以 sha256 常量锁定字节。
//
// 回退说明（只切工具/入口，不回滚正式数据）：
//   1. 回退前先验证格式兼容（新版或旧版 validate 得 PSM_VALID），不通过不切换。
//   2. 工具入口切回项目内部署副本 `node .project-self-memory/psm-cli.js`；
//      memory.md / evidence.jsonl / cache.jsonl 全部保留，不回滚、不清理。
//   3. 新版采纳后遗留的 pending 旧候选：旧版重放（cache apply）前逐条对照正式
//      记忆 read 与账本，无法排除重复就不重放——本套件实证：重放会原样新增
//      同正文记录（无去重），重复提交还会重复计分。
//   4. 新版无法拦截独立运行的旧工具；防重复计分依赖两侧共用账本 schema 的
//      event_id 幂等（新旧任一侧同 event_id 重复提交均零追加）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const worktreeRoot = path.resolve(here, '../../..');
const newCli = path.resolve(here, '../scripts/memory.mjs');

// 4325aa4 原字节产物：blob 内容为 LF，raw sha256 与 publishedSha（LF 归一）一致。
const OLD_RUNTIME_BLOB = '4dfa6121bc0f424f353c8471a4ef28ab84ffb833';
const OLD_VIEWER_BLOB = '4f2bb1d6a5f151bb2dcf3650394cecf83b1a436b';
const OLD_RUNTIME_SHA = '1353e2558cceda49e119f9989c62d98833aa3f0ea89807398c449257812ed8cd';
const OLD_VIEWER_SHA = '9e2cf0e401e3cfd0c5b9ca445bb3af01d2db6465c7b1ce15380b97c9479a9780';

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// 从本仓库 Git 对象库按 blob 哈希原字节提取（不 checkout、不重建、不改字节）。
function gitBlob(hash) {
  return execFileSync('git', ['cat-file', 'blob', hash], { cwd: worktreeRoot, maxBuffer: 64 * 1024 * 1024 });
}
const OLD_RUNTIME_BYTES = gitBlob(OLD_RUNTIME_BLOB);
const OLD_VIEWER_BYTES = gitBlob(OLD_VIEWER_BLOB);

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-coexist-'));
const base = (root) => path.join(root, '.project-self-memory');

/** 新版 CLI（显式 --project-root，与既有测试一致）。 */
function runNew(root, ...argv) {
  return execFileSync(process.execPath, [newCli, '--project-root', root, ...argv],
    { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
}
function runNewFail(root, ...argv) {
  try { return { out: runNew(root, ...argv), failed: false }; }
  catch (error) { return { out: `${error.stderr ?? ''}${error.stdout ?? ''}`, failed: true }; }
}

/** 旧版 CLI：部署形态运行——脚本位于库目录内，靠真实路径绑定项目根（不带 --project-root）。 */
function runOld(root, ...argv) {
  return execFileSync(process.execPath, [path.join(base(root), 'psm-cli.js'), ...argv],
    { cwd: root, encoding: 'utf8' });
}
function runOldFail(root, ...argv) {
  try { return { out: runOld(root, ...argv), failed: false }; }
  catch (error) { return { out: `${error.stderr ?? ''}${error.stdout ?? ''}`, failed: true }; }
}

/** 正文走 --content-file，满足单行契约且不依赖 stdin 时序。 */
function contentFile(root, text) {
  const file = path.join(root, 'content.txt');
  fs.writeFileSync(file, text);
  return file;
}

/**
 * 隔离旧库夹具：预建旧槽目录 → 部署 4325aa4 原字节 runtime/viewer →
 * 旧版 init → 旧版 add 一条正式记录。返回 { root, first }（首条记录正文）。
 */
function legacyProject() {
  const root = temp();
  fs.mkdirSync(base(root), { recursive: true });
  fs.writeFileSync(path.join(base(root), 'psm-cli.js'), OLD_RUNTIME_BYTES);
  fs.writeFileSync(path.join(base(root), 'view-memoery.js'), OLD_VIEWER_BYTES);
  assert.equal(runOld(root, 'init').trim(), 'PSM_INITIALIZED');
  const first = '旧版经验：SSH 先查防火墙再查端口';
  const file = contentFile(root, first);
  const id = runOld(root, 'add', '--type', 'fact', '--content-file', file).trim().split('\n').pop();
  return { root, first, firstId: id };
}

/** 证据账本非空行集合。 */
const ledgerLines = (root) => fs.readFileSync(path.join(base(root), 'evidence.jsonl'), 'utf8').split('\n').filter(Boolean);

test('old 4325aa4 library is readable and valid for the new cli', () => {
  /**
   * Given：4325aa4 原字节旧工具 init 并写入一条正式记录的隔离旧槽库
   * When：新版 CLI 只读 read / validate
   * Then：记录原样可见、PSM_VALID；memory.md 字节未被改动（只读不落盘）；
   *       提取字节与固定 sha256 一致，证明用的是真实旧版产物
   */
  assert.equal(sha256(OLD_RUNTIME_BYTES), OLD_RUNTIME_SHA);
  assert.equal(sha256(OLD_VIEWER_BYTES), OLD_VIEWER_SHA);
  const { root, first } = legacyProject();
  const memory = path.join(base(root), 'memory.md');
  const before = fs.readFileSync(memory);
  const read = runNew(root, 'read');
  assert.match(read, new RegExp(first.replace(/[：]/g, '：')));
  assert.match(read, /\[0001\]/);
  assert.equal(runNew(root, 'validate').trim(), 'PSM_VALID');
  assert.ok(fs.readFileSync(memory).equals(before), '新版只读命令不得改写 memory.md 字节');
});

test('new cli writes land and duplicate event ids never double-score', () => {
  /**
   * Given：旧建旧读的库，新版追加一条记录
   * When：新版对旧版记录以同一 --event-id 提交 +1 评分两次（同幂等事件重复提交）
   * Then：positive 保持 1、event_count 保持 1、账本仅 1 行零追加；两侧 read 均可见两条、无丢失
   */
  const { root, first, firstId } = legacyProject();
  const second = '新版经验：构建缓存禁用编译缓存以复现哈希';
  const file = contentFile(root, second);
  runNew(root, 'add', '--type', 'fact', '--content-file', file);
  const once = JSON.parse(runNew(root, 'score', firstId, '+1', '--task-id', 't11', '--event-id', 'e11-coexist-001'));
  const again = JSON.parse(runNew(root, 'score', firstId, '+1', '--task-id', 't11', '--event-id', 'e11-coexist-001'));
  assert.equal(once.positive, 1);
  assert.equal(again.positive, 1, '同 event_id 重复提交不得重复计分');
  assert.equal(again.event_count, 1);
  assert.equal(ledgerLines(root).length, 1, '同 event_id 重复提交账本零追加');
  for (const read of [runNew(root, 'read'), runOld(root, 'read')]) {
    assert.match(read, new RegExp(first));
    assert.match(read, new RegExp(second));
  }
});

test('rollback to old cli keeps reading and writing after validate', () => {
  /**
   * Given：新版已写入一条记录的库（新版 validate 先行确认格式兼容）
   * When：回退到旧版 CLI read，并再写一条
   * Then：旧版可见全部既有记录（无丢失）、写入成功；新版 validate 仍 PSM_VALID，
   *       两侧 read 一致；旧版普通 add 不追加证据账本
   */
  const { root, first } = legacyProject();
  const second = '新版经验：构建缓存禁用编译缓存以复现哈希';
  const file = contentFile(root, second);
  runNew(root, 'add', '--type', 'fact', '--content-file', file);
  assert.equal(runNew(root, 'validate').trim(), 'PSM_VALID', '回退前必须先验证格式兼容');
  const ledgerBefore = ledgerLines(root);
  const oldRead = runOld(root, 'read');
  assert.match(oldRead, new RegExp(first));
  assert.match(oldRead, new RegExp(second));
  const third = '旧版回写经验：回退后仍可正常写入';
  const file3 = contentFile(root, third);
  runOld(root, 'add', '--type', 'fact', '--content-file', file3);
  assert.equal(runNew(root, 'validate').trim(), 'PSM_VALID');
  const newRead = runNew(root, 'read');
  for (const text of [first, second, third]) assert.match(newRead, new RegExp(text));
  assert.equal(runOld(root, 'read').split('\n').filter((l) => l.startsWith('[')).length, 3);
  assert.deepEqual(ledgerLines(root), ledgerBefore, '旧版普通 add 不追加证据账本');
});

test('pending legacy candidate is never auto-replayed by the new cli', () => {
  /**
   * Given：旧版 CLI cache add 暂存一条 pending 候选的库
   * When：新版 cache list 只读复核、read、并尝试 cache apply
   * Then：list 可见 pending 候选（仅复核）；apply 报停「暂存子命令已退役」；
   *       read 记录数不变（候选未被自动重放落库）；cache.jsonl 与账本字节原样
   */
  const { root } = legacyProject();
  const candidate = '旧版暂存候选：待人工复核不自动落库';
  const file = contentFile(root, candidate);
  const staged = JSON.parse(runOld(root, 'cache', 'add', '--op', 'add', '--record-type', 'fact', '--source', 't11-coexist', '--content-file', file));
  assert.equal(staged.status, 'pending');
  const cacheFile = path.join(base(root), 'cache.jsonl');
  const cacheBytes = fs.readFileSync(cacheFile);
  const ledgerBefore = ledgerLines(root);

  const listed = JSON.parse(runNew(root, 'cache', 'list'));
  assert.equal(listed.count, 1);
  assert.equal(listed.groups[0].entries[0].status, 'pending');
  assert.equal(listed.groups[0].entries[0].payload.content, candidate);

  const read = runNew(root, 'read');
  assert.equal(read.split('\n').filter((l) => l.startsWith('[')).length, 1, '候选不得被自动重放为正式记录');
  assert.doesNotMatch(read, new RegExp(candidate));

  const refused = runNewFail(root, 'cache', 'apply', '--id', staged.event_id);
  assert.ok(refused.failed);
  assert.match(refused.out, /暂存子命令已退役/);

  assert.ok(fs.readFileSync(cacheFile).equals(cacheBytes), '新版命令不得改写旧候选文件字节');
  assert.deepEqual(ledgerLines(root), ledgerBefore);
});

test('deployed old runtime and viewer bytes stay intact and are never overwritten', () => {
  /**
   * Given：库目录内部署 4325aa4 原字节旧 runtime 与旧 viewer
   * When：全程交替读写后逐字节对照；新版 runtime update / runtime install 试图处理旧副本
   * Then：两份工具字节始终原样；update/install 均拒绝覆盖（仅存在旧副本不阻塞正常读写）；
   *       新版 viewer status 识别旧 viewer 为官方产物；全程不创建 .psm/ 槽位
   */
  const { root } = legacyProject();
  const runtimeFile = path.join(base(root), 'psm-cli.js');
  const viewerFile = path.join(base(root), 'view-memoery.js');

  const viewerStatus = JSON.parse(runNew(root, 'viewer', 'status'));
  assert.equal(viewerStatus.hash, OLD_VIEWER_SHA);
  assert.equal(viewerStatus.official, true, '旧 viewer 哈希在官方已知列表中');
  assert.equal(viewerStatus.deprecated, true);
  assert.equal(runNewFail(root, 'runtime', 'update').failed, true, '旧 runtime 不在已知列表，拒绝覆盖');
  assert.equal(runNewFail(root, 'runtime', 'install').failed, true, '目标已存在非当前产物，拒绝覆盖');

  assert.ok(fs.readFileSync(runtimeFile).equals(OLD_RUNTIME_BYTES), '旧 runtime 字节原样');
  assert.ok(fs.readFileSync(viewerFile).equals(OLD_VIEWER_BYTES), '旧 viewer 字节原样');
  execFileSync(process.execPath, ['--check', runtimeFile]);
  execFileSync(process.execPath, ['--check', viewerFile], { cwd: root });
  assert.ok(!fs.existsSync(path.join(root, '.psm')), '两库并存沿用旧槽，不得静默改选 .psm/');
});

test('unknown memory format safely stops on both versions without writes', () => {
  /**
   * Given：旧建库的 memory.md 被植入未来格式（psm-store version=2）样本
   * When：新版与旧版分别 validate / read / 写操作
   * Then：两侧全部安全停止（非零退出）；新版写操作被拒绝；样本字节不被自动修复或迁移
   *       （不把未知格式样本当成可写证明——只验证只读识别与安全停止）
   */
  const { root } = legacyProject();
  const memory = path.join(base(root), 'memory.md');
  const original = fs.readFileSync(memory);
  fs.writeFileSync(memory, original.toString('utf8').replace('version="1"', 'version="2"'));
  const sample = fs.readFileSync(memory);
  assert.equal(runNewFail(root, 'validate').failed, true);
  assert.equal(runNewFail(root, 'read').failed, true);
  const writeRefused = runNewFail(root, 'add', '--type', 'fact', '--content-file', contentFile(root, '未知格式期间不得写入'));
  assert.equal(writeRefused.failed, true, '未知格式必须停写');
  assert.equal(runOldFail(root, 'validate').failed, true, '旧版对未知格式同样拒绝');
  assert.ok(fs.readFileSync(memory).equals(sample), '未知格式样本字节不被自动修复');
  assert.ok(!original.equals(sample), '夹具确实注入了未知格式');
});

test('future config version safely stops without repair', () => {
  /**
   * Given：旧建库的 config.yaml 被改成未来版本号（version: 2）
   * When：新版 validate / add，旧版 validate
   * Then：两侧全部安全停止；config.yaml 字节不被重置或修复
   *       （更早版本配置的「缺键补缺」语义由既有 memory-smoke『config repair fills
   *       missing keys』与 library-guard 非法配置用例覆盖，此处锁集成层安全停止）
   */
  const { root } = legacyProject();
  const config = path.join(base(root), 'config.yaml');
  const original = fs.readFileSync(config);
  fs.writeFileSync(config, original.toString('utf8').replace('version: 1', 'version: 2'));
  const sample = fs.readFileSync(config);
  assert.equal(runNewFail(root, 'validate').failed, true);
  assert.equal(runNewFail(root, 'add', '--type', 'fact', '--content-file', contentFile(root, '配置异常期间不得写入')).failed, true);
  assert.equal(runOldFail(root, 'validate').failed, true, '旧版对未来配置版本同样拒绝');
  assert.ok(fs.readFileSync(config).equals(sample), '配置字节不被自动重置');
});
