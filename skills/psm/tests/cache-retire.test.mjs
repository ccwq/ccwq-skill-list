// 工单10 切片1：CLI 暂存子命令退役（spec §6.3）。
//
// 契约：新版 CLI 的旧暂存子命令（cache add/apply/discard/prune，含 list/show 的
// 写语境读法）明确失败并给新版用法；绝不转换成直接写入或任务，不改写旧文件字节。
// cache list/show 作为只读复核入口保留（spec §6.5：用户点名才只读复核旧候选），
// 但不再提供任何写入、落库、清理路径。
//
// 防回归：工单10 的核心风险是「退役被实现成自动迁移或清空」——本文件逐字节锁定
// 旧候选与库文件，证明退役路径零写入、零删除、零标记。

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHash } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../scripts/memory.mjs');

function runCli(root, ...argv) {
  return execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
}

/** 期望失败的运行：返回 { stderr }，非零退出由 execFileSync 抛出时捕获。 */
function runCliFail(root, ...argv) {
  try {
    runCli(root, ...argv);
    return { stderr: '', failed: false };
  } catch (error) {
    return { stderr: `${error.stderr ?? ''}${error.stdout ?? ''}`, failed: true };
  }
}

/** 建一个旧槽库（显式预建目录走旧选址），写入一条正式记录和一条 pending 旧候选。 */
function legacyProjectWithCandidate() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-retire-'));
  fs.mkdirSync(path.join(root, '.project-self-memory'));
  runCli(root, 'init');
  // event_id 用真实旧版格式（32 位 hex）；候选正文与来源模拟真实旧库。
  const eventId = 'a1b2c3d4e5f601728394a5b6c7d8e9f0';
  fs.writeFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), JSON.stringify({
    event_id: eventId,
    type: 'add',
    target_refid: null,
    target_record_version: null,
    base_content: null,
    payload: { content: '旧候选内容，等待复核', record_type: 'fact', group: null },
    evidence: { reason: '', observation: '', event_id: null, kind: null, observed_at: null },
    source: 'old-session',
    created_at: '2026-09-01T00:00:00Z',
    processed_at: null,
    status: 'pending',
  }) + '\n');
  return root;
}

/** 库目录逐文件 SHA-256 快照（含子目录与 cache.jsonl），证明字节原样。 */
function libraryHashes(root) {
  const base = path.join(root, '.project-self-memory');
  const out = new Map();
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.set(path.relative(base, p).replaceAll('\\', '/'), createHash('sha256').update(fs.readFileSync(p)).digest('hex'));
    }
  };
  walk(base);
  return out;
}

test('cli cache subcommands are retired', async (t) => {
  // 每个用例独立临时项目，互不共享状态。
  const newRoot = () => legacyProjectWithCandidate();

  await t.test('cache add 明确退役：报停、给新版用法、不写 cache.jsonl', () => {
    /**
     * Given：旧库样本含一条 pending 旧候选
     * When：CLI 调用 cache add 尝试暂存新候选
     * Then：命令失败并提示暂存已退役与新版用法；cache.jsonl 字节不变，无新条目
     * 背景：spec §6.3「新版 CLI 的旧暂存子命令明确失败」；退役不是改成直接写入
     */
    const root = newRoot();
    const before = fs.readFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), 'utf8');
    const result = runCliFail(root, 'cache', 'add', '--op', 'add', '--record-type', 'fact', '--content-file', 'x.txt', '--source', 's1');
    assert.ok(result.failed, 'cache add 必须失败');
    assert.match(result.stderr, /暂存.*退役|已停用|不再提供/);
    // 新版用法提示：必须指到现行收尾确认/收尾预览路径，不能只报错不指路。
    assert.match(result.stderr, /收尾确认|收尾预览/);
    const after = fs.readFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), 'utf8');
    assert.equal(after, before, 'cache.jsonl 字节不变，不追加、不改写');
  });

  await t.test('cache apply 明确退役：报停、不落库、候选不标记不删除', () => {
    /**
     * Given：旧库样本含一条 pending 旧候选与正式记忆库
     * When：CLI 调用 cache apply 尝试落库
     * Then：命令失败并提示已退役；候选 status 仍为 pending，memory.md 无变化
     * 背景：spec §6.5「拒绝或完成均不标记、不删除旧候选」
     */
    const root = newRoot();
    const memoryBefore = fs.readFileSync(path.join(root, '.project-self-memory', 'memory.md'), 'utf8');
    const cacheBefore = fs.readFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), 'utf8');
    const result = runCliFail(root, 'cache', 'apply', '--id', 'a1b2c3d4e5f601728394a5b6c7d8e9f0', '--decision', 'write');
    assert.ok(result.failed, 'cache apply 必须失败');
    assert.match(result.stderr, /暂存.*退役|已停用|不再提供/);
    assert.equal(fs.readFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), 'utf8'), cacheBefore, '候选字节不变（不标记 applied/discarded）');
    assert.equal(fs.readFileSync(path.join(root, '.project-self-memory', 'memory.md'), 'utf8'), memoryBefore, '正式记忆库不变（不落库）');
  });

  await t.test('cache discard 明确退役：候选不被标记 discarded', () => {
    /**
     * Given：旧库样本含一条 pending 旧候选
     * When：CLI 调用 cache discard
     * Then：命令失败；候选 status 仍为 pending，字节不变
     * 背景：退役入口不允许绕道标记；用户按现行规则复核确认，不由 CLI 代改
     */
    const root = newRoot();
    const before = fs.readFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), 'utf8');
    const result = runCliFail(root, 'cache', 'discard', '--id', 'a1b2c3d4e5f601728394a5b6c7d8e9f0');
    assert.ok(result.failed, 'cache discard 必须失败');
    assert.equal(fs.readFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), 'utf8'), before, '候选字节不变');
  });

  await t.test('cache prune 明确退役：不清理任何条目', () => {
    /**
     * Given：旧库样本含一条 pending 旧候选
     * When：CLI 调用 cache prune
     * Then：命令失败；cache.jsonl 字节不变（候选没有被清理）
     * 背景：spec §6.5「不标记、不清理旧文件，不重建队列」
     */
    const root = newRoot();
    const before = fs.readFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), 'utf8');
    const result = runCliFail(root, 'cache', 'prune');
    assert.ok(result.failed, 'cache prune 必须失败');
    assert.equal(fs.readFileSync(path.join(root, '.project-self-memory', 'cache.jsonl'), 'utf8'), before, '候选字节不变，不清理');
  });

  await t.test('cache list/show 保留只读复核：返回原候选与当前记忆现状', () => {
    /**
     * Given：旧库样本含一条 pending 旧候选
     * When：CLI 调用 cache list 与 cache show
     * Then：两者成功返回 JSON，候选仍按 pending 呈现，附目标现状；零写入
     * 背景：spec §6.5「用户点名才只读复核旧候选」——识别与展示必须仍可用
     */
    const root = newRoot();
    const hashesBefore = libraryHashes(root);
    const list = JSON.parse(runCli(root, 'cache', 'list'));
    assert.equal(list.count, 1, '候选按 pending 呈现');
    assert.equal(list.groups[0].entries[0].event_id, 'a1b2c3d4e5f601728394a5b6c7d8e9f0');
    const shown = JSON.parse(runCli(root, 'cache', 'show', 'a1b2c3d4e5f601728394a5b6c7d8e9f0'));
    // cache show 顶层即条目对象（附 current/base_content 快照字段）。
    assert.equal(shown.event_id, 'a1b2c3d4e5f601728394a5b6c7d8e9f0');
    for (const [rel, hash] of libraryHashes(root)) {
      assert.equal(hash, hashesBefore.get(rel), `只读复核零写入：${rel}`);
    }
  });

  await t.test('退役对未知子命令与缺参同样明确失败：不是「无候选即成功」', () => {
    /**
     * Given：旧库样本
     * When：CLI 调用 cache prune --older-than 7d 与 cache apply --id 不存在的 id
     * Then：两者都在「退役」层面失败（统一报停文案），不是执行后报找不到
     * 背景：退役必须先于一切执行（含锁获取与读缓存），保持报停语义单一
     */
    const root = newRoot();
    const prune = runCliFail(root, 'cache', 'prune', '--older-than', '7d');
    assert.ok(prune.failed);
    assert.match(prune.stderr, /暂存.*退役|已停用|不再提供/);
    const apply = runCliFail(root, 'cache', 'apply', '--id', 'does-not-exist', '--decision', 'write');
    assert.ok(apply.failed);
    assert.match(apply.stderr, /暂存.*退役|已停用|不再提供/);
  });

  await t.test('旧候选与全库文件在退役后逐字节保持原样', () => {
    /**
     * Given：旧库样本含 pending 旧候选、正式记录、配置与证据账本
     * When：连续调用全部已退役子命令（add/apply/discard/prune）与只读复核（list/show）
     * Then：库目录全部文件（含备份目录）逐字节 SHA-256 一致
     * 背景：工单10 验收第6条「旧候选、配置和未授权数据保持原样」的 CLI 面
     */
    const root = newRoot();
    const before = libraryHashes(root);
    for (const argv of [
      ['cache', 'add', '--op', 'add', '--record-type', 'fact', '--source', 's'],
      ['cache', 'apply', '--id', 'a1b2c3d4e5f601728394a5b6c7d8e9f0', '--decision', 'write'],
      ['cache', 'discard', '--id', 'a1b2c3d4e5f601728394a5b6c7d8e9f0'],
      ['cache', 'prune'],
      ['cache', 'list'],
      ['cache', 'show', 'a1b2c3d4e5f601728394a5b6c7d8e9f0'],
    ]) {
      try { runCli(root, ...argv); } catch { /* 退役子命令按设计失败；只读应成功 */ }
    }
    const after = libraryHashes(root);
    assert.deepEqual([...after.keys()], [...before.keys()], '无文件新增或删除');
    for (const [rel, hash] of after) assert.equal(hash, before.get(rel), `${rel} 字节不变`);
  });
});
