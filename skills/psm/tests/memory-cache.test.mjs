// 工单10 后的 cache 模块回归：
// - 写语境子命令（cache add/apply/discard/prune）已退役：只断言报停与零副作用；
// - 只读复核（cache list/show）保留：覆盖 stale 派生、冲突分组、diff 快照、
//   解析校验与跨会话留存——种子数据经模块解析器直接落盘，复用 cache 解析，
//   不把现有模块与断言一网打尽，正式数据/版本/锁口径不弱化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
const run = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8' });
const runFail = (root, ...argv) => {
  try {
    execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', stdio: 'pipe' });
    return null;
  } catch (error) {
    return `${error.stderr || ''}${error.stdout || ''}`;
  }
};
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-cache-'));
// 选址感知夹具（工单 14）：库文件跟随实际选中的库目录（.psm/ 或旧槽）。
import { dataBase, dataMemory } from './helpers/data-base.mjs';
const cacheFile = (root) => path.join(dataBase(root), 'cache.jsonl');
const memoryFile = (root) => dataMemory(root);
const write = (root, name, text) => {
  const file = path.join(root, name);
  fs.writeFileSync(file, text);
  return file;
};

function addRecord(root, content, type = 'fact') {
  const body = write(root, 'body.txt', content);
  return run(root, 'add', '--type', type, '--content-file', body).trim();
}

// ---------------------------------------------------------------------------
// 种子工具：写语境子命令退役后，为只读复核用例直接构造合法 cache.jsonl。
// 复用 cache 模块自身的 normaliseEntry / cacheEventId / payloadFingerprint，
// 保证种子条目与真实旧库字节形态一致（工单10 旧候选兼容面）。
// ---------------------------------------------------------------------------
import {
  cacheEventId, normaliseEntry, payloadFingerprint,
} from '../scripts/memory-cache.mjs';
import { recordVersion } from '../scripts/evidence-ledger.mjs';

/** event_id 与旧版 CLI 同一算法（type + target + payload 指纹 + source）。 */
const seedId = (entry) => cacheEventId({
  type: entry.type,
  target_refid: entry.target_refid || '',
  fingerprint: payloadFingerprint(entry.payload ?? {}),
  source: entry.source ?? 'seed',
});

/** 把一条候选按模块校验规则追加进库目录 cache.jsonl（绕过退役子命令）。 */
function seedCandidate(root, entry) {
  const full = {
    target_refid: null, target_record_version: null, base_content: null,
    payload: null, evidence: {}, source: 'seed', created_at: '2026-09-01T00:00:00Z',
    processed_at: null, status: 'pending', ...entry,
  };
  const line = normaliseEntry({ ...full, event_id: full.event_id ?? seedId(full) });
  fs.appendFileSync(cacheFile(root), JSON.stringify(line) + '\n');
  return line;
}

/** 取目标记录当前 record_version（与 CLI stale 派生同一算法）。 */
function currentRecordVersion(root, id) {
  return recordVersion(JSON.parse(run(root, 'inspect', id)));
}

/**
 * Given：新建项目已 init，cache.jsonl 里有一条 add 候选（旧库字节形态）
 * When：执行 cache list 与 cache show
 * Then：list 按组返回该条目，show 返回同一条目及内联 evidence
 * 防回归：只读复核读不到旧候选，或 show 与 list 形状不一致（工单10 §6.5 复核入口）
 */
test('cache list and show surface a seeded legacy candidate', () => {
  const root = temp();
  run(root, 'init');
  const added = seedCandidate(root, {
    type: 'add',
    payload: { content: 'CACHE_LIST_SENTINEL_1a2b', record_type: 'fact', group: null },
  });

  const listed = JSON.parse(run(root, 'cache', 'list'));
  assert.equal(listed.count, 1);
  assert.equal(listed.groups.length, 1);
  assert.equal(listed.groups[0].kind, 'new');
  assert.equal(listed.groups[0].entries[0].event_id, added.event_id);
  assert.equal(listed.groups[0].entries[0].payload.content, 'CACHE_LIST_SENTINEL_1a2b');
  assert.equal(listed.groups[0].entries[0].payload.record_type, 'fact');

  const shown = JSON.parse(run(root, 'cache', 'show', added.event_id));
  assert.equal(shown.event_id, added.event_id);
  assert.equal(shown.status, 'pending');
  assert.equal(typeof shown.evidence, 'object');
});

/**
 * Given：任一旧库样本
 * When：调用已退役写子命令 cache add
 * Then：明确失败并给新版用法（收尾确认），cache.jsonl 字节不变
 * 防回归：退役被实现成静默成功或直接写入（spec §6.3）
 */
test('cache add is retired with usage hint and zero writes', () => {
  const root = temp();
  run(root, 'init');
  seedCandidate(root, { type: 'add', payload: { content: '旧候选', record_type: 'fact', group: null } });
  const before = fs.readFileSync(cacheFile(root), 'utf8');
  const failure = runFail(root, 'cache', 'add', '--op', 'add', '--record-type', 'fact', '--content-file', write(root, 'b.txt', '新候选'));
  assert.match(failure, /退役/);
  assert.match(failure, /收尾确认|收尾预览/);
  assert.equal(fs.readFileSync(cacheFile(root), 'utf8'), before);
});

/**
 * Given：任一旧库样本
 * When：调用已退役的 cache apply / discard / prune
 * Then：全部明确失败，旧候选与记忆库逐字节不变（不标记、不落库、不清理）
 * 防回归：退役入口绕道执行（apply 落库 / discard 标记 / prune 清理）
 */
test('cache apply, discard and prune are retired without touching files', () => {
  const root = temp();
  run(root, 'init');
  const id = addRecord(root, 'RETIRE_BASE_RECORD_5e6f');
  const entry = seedCandidate(root, {
    type: 'update', target_refid: id,
    target_record_version: currentRecordVersion(root, id),
    base_content: 'RETIRE_BASE_RECORD_5e6f',
    payload: { content: '改写候选', record_type: null, group: null },
  });
  const cacheBefore = fs.readFileSync(cacheFile(root), 'utf8');
  const memoryBefore = fs.readFileSync(memoryFile(root), 'utf8');

  assert.match(runFail(root, 'cache', 'apply', '--id', entry.event_id, '--decision', 'write'), /退役/);
  assert.match(runFail(root, 'cache', 'discard', '--id', entry.event_id), /退役/);
  assert.match(runFail(root, 'cache', 'prune'), /退役/);

  assert.equal(fs.readFileSync(cacheFile(root), 'utf8'), cacheBefore, '候选不被标记或清理');
  assert.equal(fs.readFileSync(memoryFile(root), 'utf8'), memoryBefore, '正式记忆库不被写入');
});

/**
 * Given：目标记录在候选暂存后被修改
 * When：执行 cache list
 * Then：该条目被标记 stale，且组内 current 是新正文
 * 防回归：失效候选被静默跳过，用户看不到自己曾想保存的结论（复核必须如实呈现）
 */
test('cache list marks entries whose target changed as stale', () => {
  const root = temp();
  run(root, 'init');
  const id = addRecord(root, 'CACHE_STALE_LIST_ORIGINAL_b1c2');
  seedCandidate(root, {
    type: 'update', target_refid: id,
    target_record_version: currentRecordVersion(root, id),
    base_content: 'CACHE_STALE_LIST_ORIGINAL_b1c2',
    payload: { content: 'CACHE_STALE_LIST_PROPOSED_b1c2', record_type: null, group: null },
  });
  const changed = write(root, 'changed.txt', 'CACHE_STALE_LIST_CHANGED_b1c2');
  run(root, 'update', id, '--content-file', changed);

  const listed = JSON.parse(run(root, 'cache', 'list'));
  assert.equal(listed.count, 1);
  const group = listed.groups.find((item) => item.refid === id);
  assert.ok(group, '失效候选仍需出现在分组里');
  assert.equal(group.kind, 'stale');
  assert.equal(group.entries[0].stale, true);
  assert.equal(group.current.content, 'CACHE_STALE_LIST_CHANGED_b1c2');
});

/**
 * Given：同一记录同时暂存 +1 与 -1 两条投票候选
 * When：执行 cache list
 * Then：两条进入同一分组且分组标记为冲突
 * 防回归：矛盾投票被拆散，用户无法一次看清取舍
 */
test('cache list groups contradictory votes on one record as a conflict', () => {
  const root = temp();
  run(root, 'init');
  const id = addRecord(root, 'CACHE_CONFLICT_TARGET_d5e6');
  seedCandidate(root, { type: '+1', target_refid: id, target_record_version: currentRecordVersion(root, id), source: 'task-a' });
  seedCandidate(root, { type: '-1', target_refid: id, target_record_version: currentRecordVersion(root, id), source: 'task-b' });

  const listed = JSON.parse(run(root, 'cache', 'list'));
  assert.equal(listed.count, 2);
  assert.equal(listed.groups.length, 1);
  assert.equal(listed.groups[0].refid, id);
  assert.equal(listed.groups[0].conflict, true);
  assert.deepEqual(listed.groups[0].entries.map((entry) => entry.type).sort(), ['+1', '-1']);
});

/**
 * Given：cache show 展示的修改候选
 * When：查看带目标记录的候选
 * Then：条目带暂存时的原基准正文（base_content）与目标记录现状，供展示 diff
 * 防回归：修改类候选缺少原正文，用户无法审阅将要覆盖的内容
 */
test('cache show exposes the current target body for diffing', () => {
  const root = temp();
  run(root, 'init');
  const id = addRecord(root, 'CACHE_DIFF_CURRENT_c4d5');
  const added = seedCandidate(root, {
    type: 'update', target_refid: id,
    target_record_version: currentRecordVersion(root, id),
    base_content: 'CACHE_DIFF_CURRENT_c4d5',
    payload: { content: 'CACHE_DIFF_PROPOSED_c4d5', record_type: null, group: null },
  });
  const shown = JSON.parse(run(root, 'cache', 'show', added.event_id));
  assert.equal(shown.current.exists, true);
  assert.equal(shown.current.content, 'CACHE_DIFF_CURRENT_c4d5');
  assert.equal(shown.payload.content, 'CACHE_DIFF_PROPOSED_c4d5');
  assert.equal(shown.base_content, 'CACHE_DIFF_CURRENT_c4d5');
});

/**
 * Given：同一记录被暂存多条修改候选
 * When：执行 cache list
 * Then：多条修改归入同一分组并标记为冲突
 * 防回归：多条修改散在不同组，用户无法一次看清取舍
 */
test('cache list groups multiple updates on one record as a conflict', () => {
  const root = temp();
  run(root, 'init');
  const id = addRecord(root, 'CACHE_MULTI_UPDATE_TARGET_d6e7');
  seedCandidate(root, {
    type: 'update', target_refid: id, source: 'task-a',
    target_record_version: currentRecordVersion(root, id),
    base_content: 'CACHE_MULTI_UPDATE_TARGET_d6e7',
    payload: { content: 'CACHE_MULTI_UPDATE_FIRST_d6e7', record_type: null, group: null },
  });
  seedCandidate(root, {
    type: 'update', target_refid: id, source: 'task-b',
    target_record_version: currentRecordVersion(root, id),
    base_content: 'CACHE_MULTI_UPDATE_TARGET_d6e7',
    payload: { content: 'CACHE_MULTI_UPDATE_SECOND_d6e7', record_type: null, group: null },
  });

  const listed = JSON.parse(run(root, 'cache', 'list'));
  assert.equal(listed.count, 2);
  assert.equal(listed.groups.length, 1);
  assert.equal(listed.groups[0].refid, id);
  assert.equal(listed.groups[0].conflict, true);
  assert.equal(listed.groups[0].entries.length, 2);
});

/**
 * Given：cache 文件里出现一条字段自相矛盾的坏条目（add 却带目标记录）
 * When：执行 cache list
 * Then：解析期整体拒绝（坏条目永不静默吞掉证据），报错说明行号
 * 防回归：坏条目被跳过后后续复核只看到半份候选（never drop evidence）
 */
test('cache list refuses a malformed entry instead of skipping it', () => {
  const root = temp();
  run(root, 'init');
  const good = seedCandidate(root, { type: 'add', payload: { content: '好候选', record_type: 'fact', group: null } });
  // 手工落一条非法行（add 带目标记录，normaliseEntry 会拒）。
  const badLine = JSON.stringify({
    event_id: crypto.randomBytes(16).toString('hex'), type: 'add', target_refid: '0001',
    target_record_version: null, base_content: null, payload: null, evidence: {},
    source: 'bad', created_at: '2026-09-01T00:00:00Z', processed_at: null, status: 'pending',
  });
  fs.writeFileSync(cacheFile(root), `${JSON.stringify(good)}\n${badLine}\n`);
  const failure = runFail(root, 'cache', 'list');
  assert.match(failure, /PSM_ERROR/);
  assert.match(failure, /line 2/);
});

/**
 * Given：两个会话各自暂存同一条新增候选
 * When：以不同 source 落两条种子
 * Then：两条都留在 cache 里（重复新增原样留存，交由复核取舍），不被静默合并
 * 防回归：跨会话的同内容候选被去重掉一条，用户少看到一条待办
 */
test('the same candidate from two sessions stays as two entries', () => {
  const root = temp();
  run(root, 'init');
  seedCandidate(root, { type: 'add', source: 'task-a', payload: { content: 'CACHE_CROSS_SESSION_f0a1', record_type: 'fact', group: null } });
  seedCandidate(root, { type: 'add', source: 'task-b', payload: { content: 'CACHE_CROSS_SESSION_f0a1', record_type: 'fact', group: null } });
  assert.equal(JSON.parse(run(root, 'cache', 'list')).count, 2);
});

/**
 * Given：init 后的项目
 * When：检查项目根 .gitignore
 * Then：cache 文件与锁文件被忽略，暂存内容不入版本库；屏蔽路径跟随实际选中的库目录
 * 防回归：cache 内容被提交进仓库；或屏蔽块仍写死旧路径而库已迁到 .psm/
 */
test('init ignores the cache file and its lock in git', () => {
  const root = temp();
  run(root, 'init');
  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  const slot = path.basename(dataBase(root));
  assert.match(ignore, new RegExp(`/${slot}/cache\\.jsonl`));
  assert.match(ignore, new RegExp(`/${slot}/cache\\.lock`));
});
