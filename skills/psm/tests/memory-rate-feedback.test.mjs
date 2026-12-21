// 选址感知夹具（工单 14）：库文件跟随统一选址。
import { dataBase } from './helpers/data-base.mjs';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySession } from '../scripts/memory-session.mjs';

/**
 * 工单 08：按可信证据确认使用反馈（spec §5.7/§5.8/§5.9、§7.1）。
 *
 * seam（沿 07 契约与 evidence-07 扩展点）：
 *   - MemorySession.endTask：auto_rate 时把「可信宿主、可归因、实际采用」的结构化证据
 *     规划为独立反馈预览 ratePreview（kind 'rate' 条目，内嵌 confirm_token），
 *     未确认零写入、不落 cache 队列；--no-rate 独立关闭，--no-save 不影响反馈。
 *   - MemorySession.applyConfirmations：勾选后经既有 CLI evidence append 直写证据账本，
 *     复用 durable event_id 幂等与同轮重试/并发语义。
 * 测试隔离：TEMP/TMP/TMPDIR 已由调用方指向 .scratch/08-temp；夹具自建自清理。
 */

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
const run = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8' });
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-rate-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});
const memory = (root) => path.join(dataBase(root), 'memory.md');
const cacheFile = (root) => path.join(dataBase(root), 'cache.jsonl');
const ledgerFile = (root) => path.join(dataBase(root), 'evidence.jsonl');

function init(root, values = {}) {
  run(root, 'init');
  const file = path.join(dataBase(root), 'config.yaml');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const [key, value] of Object.entries(values)) {
    const index = lines.findIndex((line) => new RegExp(`^${key}:`).test(line));
    if (index >= 0) lines[index] = `${key}: ${value}`;
    else lines.push(`${key}: ${value}`);
  }
  fs.writeFileSync(file, lines.join('\n'));
}

function addRecord(root, content) {
  const body = path.join(root, 'candidate.txt');
  fs.writeFileSync(body, content);
  run(root, 'add', '--type', 'fact', '--content-file', body);
}

function auditLog() {
  const events = [];
  return { events, emit: (event) => events.push(event) };
}

const eligible = (content) => ({
  type: 'fact', content, verified: true, isNew: true, conflictFree: true,
  evidence: { reason: '任务实测结论', observation: content },
});

const envelopeFor = (end, key) => {
  const pool = [...(end.ratePreview ? end.ratePreview.items : []), ...(end.savePreview ? end.savePreview.items : [])];
  return pool.find((item) => item.key === key)
    // rate 键含 event_id 尾段（复核 08-4 按结果去重）；`rate:<id>` 前缀即定位唯一条目。
    || pool.find((item) => item.key.startsWith(`${key}:`));
};
const rateRow = (applied, id) => applied.items.find((row) => row.kind === 'rate' && row.key.startsWith(`rate:${id}:`));

/**
 * Given：有效库，auto_save=false、auto_rate=true（--no-save 不关反馈）
 * When：收尾提交一条可信宿主、可直接归因的使用结果，不做任何确认
 * Then：endTask 给出独立的 ratePreview（kind 'rate'，含依据与 token）；
 *       savePreview 为 null；memory.md、evidence.jsonl、cache.jsonl 均不变
 * 防回归：反馈仍自动写 cache 投票队列（旧语义）；或被 --no-save 连带关闭
 */
test('trusted attributable outcome yields independent rate preview without any writes', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'RATE_TRUSTED_SENTINEL_08a1');
  const before = fs.readFileSync(memory(root));
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'rate-task-01', query: 'RATE_TRUSTED_SENTINEL_08a1' });
  const loaded = session.loadedRecords.get('0001');
  assert.ok(loaded, '夹具记录应被加载');

  const end = await session.endTask({ evidence: [{
    recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-01',
    kind: 'applied_success', source: 'automatic', host_confirmed: true,
    direct_result: { adopted: true, observable: '构建通过' },
  }] });

  assert.ok(end.ratePreview, '应给出独立的使用反馈预览');
  assert.equal(end.ratePreview.items.length, 1);
  const item = end.ratePreview.items[0];
  assert.equal(item.kind, 'rate', '反馈条目 kind 应为 rate');
  assert.equal(item.target, '0001');
  assert.ok(item.evidence, '反馈条目应带依据');
  assert.ok(item.confirm_token, '反馈条目应内嵌确认 token');
  assert.equal(end.savePreview, null, '无内容候选时不出保存预览（反馈独立成立）');
  assert.ok(end.confirmHandle, '存在待确认条目时应给出确认句柄');
  assert.deepEqual(end.confirmHandle, { item_count: 1, next_action: 'applyConfirmations' },
    'confirmHandle 描述符与 07 契约一致（不含 token）');
  assert.deepEqual(fs.readFileSync(memory(root)), before, '未确认不得改写 memory.md');
  assert.equal(fs.existsSync(ledgerFile(root)) ? fs.readFileSync(ledgerFile(root), 'utf8') : '', '', '未确认不得写证据账本');
  assert.equal(fs.existsSync(cacheFile(root)), false, '反馈不得再写 cache 投票队列');
  assert.equal(JSON.parse(run(root, 'cache', 'list')).count, 0, '不得产生候选队列');
});

/**
 * Given：反馈预览含一条可信宿主的正向结果条目
 * When：宿主勾选并 applyConfirmations
 * Then：evidence.jsonl 新增该 event_id 事件，账本事件字段完整；
 *       memory.md、cache.jsonl 均不变（反馈不碰内容库）
 * 防回归：反馈直写 memory.md，或未经勾选即写账本
 */
test('confirmed rate item appends a durable evidence event', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'RATE_WRITE_SENTINEL_08b2');
  const before = fs.readFileSync(memory(root));
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'rate-task-02', query: 'RATE_WRITE_SENTINEL_08b2' });
  const loaded = session.loadedRecords.get('0001');
  const end = await session.endTask({ evidence: [{
    recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-02',
    kind: 'applied_success', source: 'automatic', host_confirmed: true,
    direct_result: { adopted: true },
  }] });

  const applied = await session.applyConfirmations([envelopeFor(end, 'rate:0001')]);

  const row = rateRow(applied, '0001');
  assert.equal(row.status, 'written', `确认反馈应写入账本：${JSON.stringify(applied.items)}`);
  const events = JSON.parse(run(root, 'evidence', 'inspect')).events;
  assert.equal(events.length, 1, '应恰好新增一条证据事件');
  assert.equal(events[0].event_id, end.ratePreview.items[0].evidence.event_id);
  assert.equal(events[0].record_id, '0001');
  assert.equal(events[0].kind, 'applied_success');
  assert.equal(events[0].source, 'automatic');
  const record = JSON.parse(run(root, 'inspect', '0001'));
  assert.equal(record.positive, 1, '确认后评分投影应生效（账本事件按既有算法正向计 1）');
  assert.equal(record.content, 'RATE_WRITE_SENTINEL_08b2', '反馈确认不改记录正文');
  // memory.md 头部的 positive/negative 投影随账本同步（既有设计，账本是唯一事实源）；
  // 记录条数不变即可证明反馈没有写入任何内容记录。
  const storeModel = fs.readFileSync(memory(root), 'utf8');
  assert.match(storeModel, /RATE_WRITE_SENTINEL_08b2/);
  assert.equal((storeModel.match(/<psm id=/g) || []).length, 1, '不得新增内容记录');
  assert.equal(fs.existsSync(cacheFile(root)), false, '反馈确认不得写 cache');
});

/**
 * Given：同一使用结果的事件已在账本（前一轮确认写入）
 * When：新会话同 task_id 重放同一 event_id 的证据并确认
 * Then：写入报 already-done，账本仍只有一条该 id 事件（同一次结果不重复计分）
 * 防回归：重复确认同一 event_id 在账本堆出重复事件
 */
test('duplicate exact event is idempotent in the ledger', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'RATE_DUP_SENTINEL_08c3');
  const first = new MemorySession({ projectRoot: root, agent: null });
  await first.beginTask({ task_id: 'rate-task-03', query: 'RATE_DUP_SENTINEL_08c3' });
  const loaded = first.loadedRecords.get('0001');
  const evidence = [{
    recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-03',
    kind: 'applied_success', source: 'automatic', host_confirmed: true,
    direct_result: { adopted: true }, event_id: 'stable-rate-event-08c3',
  }];
  const firstEnd = await first.endTask({ evidence });
  const firstApplied = await first.applyConfirmations([envelopeFor(firstEnd, 'rate:0001')]);
  assert.equal(rateRow(firstApplied, '0001').status, 'written');
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 1);

  const second = new MemorySession({ projectRoot: root, agent: null });
  await second.beginTask({ task_id: 'rate-task-03', query: 'RATE_DUP_SENTINEL_08c3' });
  const secondEnd = await second.endTask({ evidence });
  const secondApplied = await second.applyConfirmations([envelopeFor(secondEnd, 'rate:0001')]);
  assert.equal(rateRow(secondApplied, '0001').status, 'already-done', `重复事件应报 already-done：${JSON.stringify(secondApplied.items)}`);
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 1, '账本不重复计分');
  assert.equal(secondApplied.counts.failed, 0);
});

/**
 * Given：反馈预览后、确认前，目标记录被外部并发修订（真实独立 CLI 写入）
 * When：宿主勾选该反馈并 applyConfirmations
 * Then：该项 paused-conflict；另一新增内容项照常 written；重预览只说明现状、
 *       不返回可执行反馈条目（旧证据不得重绑新版本）；账本保持 0
 * 防回归：漂移后旧结果经重新勾选被计入未被使用的新版本
 */
test('concurrent record change pauses the rate item and siblings continue', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'true', auto_rate: 'true' });
  addRecord(root, 'RATE_RACE_SENTINEL_08d4');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'rate-task-04', query: 'RATE_RACE_SENTINEL_08d4' });
  const loaded = session.loadedRecords.get('0001');
  const end = await session.endTask({
    conclusions: [eligible('RATE_RACE_NEW_08d4')],
    evidence: [{
      recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-04',
      kind: 'applied_success', source: 'automatic', host_confirmed: true,
      direct_result: { adopted: true },
    }],
  });

  // 预览之后、确认之前，外部并发修订目标记录。
  const body = path.join(root, 'race.txt');
  fs.writeFileSync(body, 'RATE_RACE_EXTERNAL_08d4');
  run(root, 'update', '0001', '--content-file', body);

  const applied = await session.applyConfirmations([
    envelopeFor(end, 'add:1'), envelopeFor(end, 'rate:0001'),
  ]);
  const rateRowRace = rateRow(applied, '0001');
  assert.equal(rateRowRace.status, 'paused-conflict', `并发变更的反馈应暂停：${JSON.stringify(applied.items)}`);
  assert.equal(applied.items.find((r) => r.key === 'add:1').status, 'written', '独立新增应继续');
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 0, '旧版本上不得写入事件');
  assert.ok(applied.rePreview, '冲突反馈应附现状说明');
  // 复核红线：旧证据不得向并发后的新版本重绑——重预览不返回可执行反馈条目。
  assert.equal(applied.rePreview.items.filter((item) => item.kind === 'rate').length, 0,
    `重预览不得返回可执行反馈条目：${JSON.stringify(applied.rePreview)}`);
  assert.ok(applied.rePreview.skipped.some((s) => s.detail && s.detail.includes('重新评估')),
    '现状说明应指出该结果须基于新版重新评估');

  // 即使强行再次勾选旧信封（任何途径），账本仍须保持 0——旧内容不再有可执行评分项。
  const second = await session.applyConfirmations([envelopeFor(end, 'rate:0001')]);
  assert.notEqual(rateRow(second, '0001').status, 'written', '旧信封不得在新版本上落账');
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 0,
    '漂移后账本必须保持 0，直至有实际绑定新版的可信证据');
});

/**
 * Given：反馈确认在「预览复核通过之后、实际落账之前」的窗口内遭遇并发修订
 *       （夹具注入：runner 放行前先用真实 CLI 改写目标记录）
 * When：确认通道按 memory.lock→evidence.lock 锁序在落账前复核当前记录版本
 * Then：写入报 paused-conflict、零事件落账（不产生「已报告写入但不计入当前
 *       记录」的事件）；不带 --expect-version 的公共 evidence append 语义不变
 * 防回归：锁外窗口的漂移让事件写到旧版本上，报告成功却不投影
 */
test('in-lock version gate rejects a drifted rate write with zero ledger events', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'RATE_CAS_SENTINEL_08h8');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'rate-task-08', query: 'RATE_CAS_SENTINEL_08h8' });
  const loaded = session.loadedRecords.get('0001');
  const end = await session.endTask({ evidence: [{
    recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-08',
    kind: 'applied_success', source: 'automatic', host_confirmed: true,
    direct_result: { adopted: true },
  }] });

  // 注入：在锁外预览复核的 inspect 返回之后、确认通道取锁之前，同步执行外部
  // 改写——漂移恰好落在「复核通过 → 锁内复核」窗口，只暴露锁内门槛；
  // 外部子进程此时不与确认通道争锁，确定性无死锁。
  const realRunCli = session.runCli;
  let injected = false;
  session.runCli = (request) => {
    const result = realRunCli(request);
    if (!injected && request.args[0] === 'inspect') {
      injected = true;
      const body = path.join(root, 'cas-race.txt');
      fs.writeFileSync(body, 'RATE_CAS_DRIFTED_08h8');
      run(root, 'update', '0001', '--content-file', body);
    }
    return result;
  };

  const applied = await session.applyConfirmations([envelopeFor(end, 'rate:0001')]);
  const row = rateRow(applied, '0001');
  assert.equal(row.status, 'paused-conflict', `锁内版本复核应拦截漂移写入：${JSON.stringify(applied.items)}`);
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 0, '漂移写入零事件落账');

  // 公共旧 CLI 通路（不带 --expect-version）语义不变：仍可按宿主授权落账。
  const publicAppend = run(root, 'evidence', 'append', '--event-json', JSON.stringify({
    schema_version: 1, event_id: 'public-channel-event-08h8', record_id: '0001',
    record_version: JSON.parse(run(root, 'inspect', '0001')).record_version,
    task_id: 'manual-public-08h8', kind: 'human_positive', source: 'manual',
  }));
  assert.match(publicAppend, /"applied":\s*true/, '公共 evidence append 不受内部确认通道影响');
});

/**
 * Given：auto_rate 开启，同批两条负向证据——来源被显式标记为非宿主
 *       （hostProvided:false + direct_causal:true），与可信宿主提交的
 *       合格负向（hostProvided:true + direct_causal:true，各自独立记录）
 * When：endTask 聚合反馈
 * Then：非宿主来源的负向进 skipped（正负分均拒绝）；可信宿主的负向照常出
 *       反馈条目（direction -1），不被前面的无效证据遮挡
 * 防回归：负向分支只查直接因果漏核实宿主来源，非宿主判定被计为 -1
 */
test('negative evidence from a non-host source is refused while host negative persists', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'RATE_NEG_HOST_A_08i9');
  addRecord(root, 'RATE_NEG_HOST_B_08i9');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'rate-task-09', query: 'RATE_NEG_HOST_A_08i9 RATE_NEG_HOST_B_08i9' });
  const loadedA = session.loadedRecords.get('0001');
  const loadedB = session.loadedRecords.get('0002');
  assert.ok(loadedA && loadedB, '夹具两条记录均应被加载');

  const end = await session.endTask({ evidence: [
    { recordId: '0001', record_version: loadedA.record_version, task_id: 'rate-task-09',
      kind: 'applied_failure', source: 'automatic', direct_causal: true, hostProvided: false },
    { recordId: '0002', record_version: loadedB.record_version, task_id: 'rate-task-09',
      kind: 'applied_failure', source: 'automatic', direct_causal: true, hostProvided: true },
  ] });

  assert.equal(end.ratePreview.items.length, 1, `只有可信宿主的负向应出条目：${JSON.stringify(end.ratePreview)}`);
  const item = end.ratePreview.items[0];
  assert.equal(item.target, '0002');
  assert.equal(item.rate.direction, '-1', '可信宿主的合格负向应保持 -1 方向');
  assert.ok(end.ratePreview.skipped.some((s) => s.detail && s.detail.includes('0001')),
    '非宿主负向应进 skipped 并说明原因');
});

/**
 * Given：同一记录在本轮提交两次实际使用结果，各有稳定且不同的 event_id
 *       （两个独立事件，如不同环境/不同时间的真实使用）
 * When：endTask 聚合反馈并确认
 * Then：两条各出一个反馈条目、确认后账本各计一条（独立结果互不吞并）；
 *       再提交同一 event_id 的重复才被按结果去重
 * 防回归：按记录粗去重让同记录的独立使用结果被相互遮挡（无效证据屏蔽效应）
 */
test('two independent outcomes on one record each get their own rate item', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'RATE_INDEPENDENT_SENTINEL_08j10');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'rate-task-10', query: 'RATE_INDEPENDENT_SENTINEL_08j10' });
  const loaded = session.loadedRecords.get('0001');

  const end = await session.endTask({ evidence: [
    { recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-10',
      kind: 'applied_success', source: 'automatic', host_confirmed: true,
      direct_result: { adopted: true }, event_id: 'independent-event-a-08j10' },
    { recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-10',
      kind: 'still_valid', source: 'automatic', host_confirmed: true,
      direct_result: { adopted: true }, event_id: 'independent-event-b-08j10' },
  ] });

  assert.equal(end.ratePreview.items.length, 2, `独立结果应各出一条：${JSON.stringify(end.ratePreview)}`);
  const eventIds = end.ratePreview.items.map((item) => item.evidence.event_id).sort();
  assert.deepEqual(eventIds, ['independent-event-a-08j10', 'independent-event-b-08j10'],
    '两条应绑定各自的稳定 event_id');

  const applied = await session.applyConfirmations(end.ratePreview.items);
  assert.equal(applied.items.filter((row) => row.status === 'written').length, 2, '两条都应写入');
  const events = JSON.parse(run(root, 'evidence', 'inspect')).events;
  assert.equal(events.length, 2, '账本应恰好两条事件');
  assert.equal(new Set(events.map((e) => e.event_id)).size, 2, '两个独立 event_id 各计一次');
});

/**
 * Given：auto_rate 开启，收尾提交四类不合格证据——模型自述（无宿主确认）、
 *       整体任务成败声明（原因不明）、伪造 task_id、仅召回声明（no kind）
 * When：endTask 聚合反馈
 * Then：全部进 skipped 展示，无反馈条目、无账本事件、无 cache
 * 防回归：模型自述或不可归因结果被当作可信使用反馈计分
 */
test('self-reported, unattributable, and unbound evidence never becomes rate items', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'true' });
  addRecord(root, 'RATE_TRUST_SENTINEL_08e5');
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'rate-task-05', query: 'RATE_TRUST_SENTINEL_08e5' });
  const loaded = session.loadedRecords.get('0001');

  const end = await session.endTask({ evidence: [
    { recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-05',
      kind: 'applied_success', source: 'automatic', direct_result: { adopted: true } },
    { recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-05',
      kind: 'applied_failure', source: 'automatic' },
    { recordId: '0001', record_version: loaded.record_version, task_id: 'forged-task',
      kind: 'applied_success', source: 'automatic', direct_causal: true },
    { recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-05' },
  ] });

  assert.equal(end.ratePreview.items.length, 0, '不可归因证据不得进反馈预览');
  assert.equal(end.ratePreview.skipped.length, 4, '每条不合格证据都应如实展示跳过原因');
  assert.equal(end.confirmHandle, null, '无合格条目时不出确认句柄');
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 0);
  assert.equal(fs.existsSync(cacheFile(root)), false, '不落任何候选队列');
});

/**
 * Given：--no-rate（任务级 auto_rate=false），auto_save 开启
 * When：收尾同时带内容候选与可信使用证据
 * Then：不出反馈预览、不写账本；savePreview 照常成立（反馈与内容相互独立）
 * 防回归：--no-rate 连带关闭内容保存，或 --no-save 连带关闭反馈
 */
test('no-rate suppresses only the rate preview while save preview persists', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'true', auto_rate: 'false' });
  addRecord(root, 'RATE_NORATE_SENTINEL_08f6');
  const audit = auditLog();
  const session = new MemorySession({ projectRoot: root, agent: null, audit });
  await session.beginTask({ task_id: 'rate-task-06', query: 'RATE_NORATE_SENTINEL_08f6' });
  const loaded = session.loadedRecords.get('0001');
  const end = await session.endTask({
    conclusions: [eligible('RATE_NORATE_NEW_08f6')],
    evidence: [{
      recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-06',
      kind: 'applied_success', source: 'automatic', host_confirmed: true,
      direct_result: { adopted: true },
    }],
  });

  assert.equal(end.ratePreview, null, '--no-rate 不得出反馈预览');
  assert.ok(end.savePreview && end.savePreview.items.length === 1, '内容保存不受 --no-rate 影响');
  assert.deepEqual(end.confirmHandle, { item_count: 1, next_action: 'applyConfirmations' },
    '确认句柄只承载内容候选（1 条），不含反馈');
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 0, '不写账本');
  assert.ok(audit.events.some((event) => event.action === 'rate' && event.outcome === 'blocked'),
    'rate 审计应为 disabled');
});

/**
 * Given：--no-save 与 --no-rate 同时关闭（两个自动动作皆关）
 * When：收尾同时带内容候选与可信使用证据
 * Then：两侧都无预览、无确认句柄，账本与内容库零写入
 * 防回归：两者都关闭时仍弹收尾确认
 */
test('no-save together with no-rate yields no preview and no confirm handle', async () => {
  const root = temp();
  init(root, { auto_load: 'true', auto_save: 'false', auto_rate: 'false' });
  addRecord(root, 'RATE_BOTH_SENTINEL_08g7');
  const before = fs.readFileSync(memory(root));
  const session = new MemorySession({ projectRoot: root, agent: null });
  await session.beginTask({ task_id: 'rate-task-07', query: 'RATE_BOTH_SENTINEL_08g7' });
  const loaded = session.loadedRecords.get('0001');
  const end = await session.endTask({
    conclusions: [eligible('RATE_BOTH_NEW_08g7')],
    evidence: [{
      recordId: '0001', record_version: loaded.record_version, task_id: 'rate-task-07',
      kind: 'applied_success', source: 'automatic', host_confirmed: true,
      direct_result: { adopted: true },
    }],
  });

  assert.equal(end.savePreview, null);
  assert.equal(end.ratePreview, null);
  assert.equal(end.confirmHandle, null, '两者皆关或皆空时不弹收尾确认');
  assert.deepEqual(fs.readFileSync(memory(root)), before);
  assert.equal(JSON.parse(run(root, 'evidence', 'inspect')).events.length, 0);
});
