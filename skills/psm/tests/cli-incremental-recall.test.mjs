import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dataBase, dataConfig, dataMemory, wikiBase } from './helpers/data-base.mjs';

const sourceCli = fileURLToPath(new URL('../scripts/memory.mjs', import.meta.url));
const bundledCli = fileURLToPath(new URL('../runtime-dist/psm-cli.js', import.meta.url));
function project(t, cli = sourceCli) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-incremental-cli-'));
  t.diagnostic(`临时夹具：${root}`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const args = (argv) => [cli, '--project-root', root, ...argv];
  const options = { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } };
  return {
    root,
    run: (...argv) => execFileSync(process.execPath, args(argv), options),
    result: (...argv) => spawnSync(process.execPath, args(argv), options),
  };
}

function fixture(t, records, cli) {
  const p = project(t, cli);
  p.run('init', '--no-gitignore');
  const idFor = (i) => String(i).padStart(4, '0');
  const memory = dataMemory(p.root);
  const writeRecords = (bodies) => fs.writeFileSync(memory,
    `<!-- <psm-store version="1" next_id="${idFor(bodies.length + 1)}" group_dimension="" /> -->\n`
    + bodies.map((body, i) => `<!-- <psm id="${idFor(i + 1)}" type="fact" status="active" positive="0" negative="0" created_at="2026-01-01T00:00:00Z" last_scored_at="" /> -->\n${body}\n`).join(''));
  writeRecords(records);
  return { ...p, writeRecords };
}

const nextKnown = (text) => text.match(/^NEXT_KNOWN:\s*(.*)$/mu)?.[1] ?? '';
const fullKnown = (text) => {
  const marker = nextKnown(text);
  if (marker) return marker.split(',');
  return Array.from(text.matchAll(/^\[(\d+)\]\[[^\]\n]+\]\[@([a-f0-9]{6})\] /gmu),
    ([, id, version]) => `${id}@${version}`);
};
const nextKnownLine = (entries) => `NEXT_KNOWN: ${entries.join(',')}\n`;
const asRef = (entry) => {
  const [id, version] = entry.split('@');
  return `[${id}][事实][REF@${version}]`;
};

function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const file = path.join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? snapshot(file) : fs.readFileSync(file)];
  }));
}

for (const [name, cli] of [['source', sourceCli], ['bundle', bundledCli]]) {
  // Given：旧格式正文包含换行、空行和形似记录头的原文。
  // When：从同一入口读取旧输出、首轮增量，再按首轮标识召回。
  // Then：旧输出逐字不变；增量保留多行正文，重放只给 REF，两轮都不写库。
  test(`${name}：首轮交付原文与标识，重放只给 REF，兼容旧文本与 JSON`, (t) => {
    const body = 'quill-gate 切流前核对上游。\n\n[0099][经验] 历史说明不是新记录。';
    const { root, run } = fixture(t, [body], cli);
    const before = snapshot(root);
    const args = ['--', 'quill-gate'];
    const plain = `[0001][事实] ${body}`;
    assert.equal(run('recall', ...args), `${plain}\n`);
    assert.equal(run('recall', '--lean', ...args), `${plain}\n`);
    const json = JSON.parse(run('recall', '--json', ...args));
    assert.equal(json.memoryContext, plain);
    assert.deepEqual(json.selectionAudit.selected_ids, ['0001']);
    const first = run('recall', '--incremental', ...args);
    const [known] = fullKnown(first);
    assert.match(known, /^0001@[a-f0-9]{6}$/u);
    assert.equal(first, `[0001][事实][@${known.split('@')[1]}] ${body}\n${nextKnownLine([known])}`);
    assert.equal(run('recall', '--lean', '--incremental', ...args), first);
    assert.equal(run('recall', '--known', known, ...args), `${asRef(known)}\n${nextKnownLine([known])}`);
    assert.deepEqual(snapshot(root), before);
  });
}

// Given：交接问题只交付一条全文；另一项查询同时命中这条和一条新记录。
// When：跨问传回首条标识，再传回全量标识；之后省略 --known 或按编号补读。
// Then：保留本轮排序和命中，只压缩已知正文；全 REF 不报未命中，清空后恢复全文。
test('跨问重复、混合与全 REF 保留命中，清空 known 或 read 可重读', (t) => {
  const firstBody = 'quill-gate handover 前先通知值班人。';
  const secondBody = 'quill-gate 切流前检查上游状态。';
  const { root, run } = fixture(t, [firstBody, secondBody]);
  const before = snapshot(root);
  const first = run('recall', '--incremental', '--', 'handover');
  const [firstKnown] = fullKnown(first);
  assert.deepEqual(fullKnown(first), [firstKnown]);
  assert.match(firstKnown, /^0001@/u);
  assert.doesNotMatch(first, /上游状态/u);
  const args = ['--', 'quill-gate'];
  const full = run('recall', '--incremental', ...args);
  const allKnown = fullKnown(full);
  const secondKnown = allKnown.find((entry) => entry.startsWith('0002@'));
  const json = JSON.parse(run('recall', '--json', ...args));
  assert.deepEqual(allKnown.map((item) => item.split('@')[0]), json.selectionAudit.selected_ids);
  assert.equal(allKnown.length, 2);
  const mixed = run('recall', '--lean', '--known', firstKnown, ...args);
  assert.equal(mixed, allKnown.map((entry) => entry === firstKnown ? asRef(entry)
    : `[0002][事实][@${secondKnown.split('@')[1]}] ${secondBody}`).join('\n\n') + `\n${nextKnownLine(allKnown)}`);
  const refs = run('recall', '--incremental', '--known', [...allKnown].reverse().join(','), ...args);
  assert.equal(refs, `${allKnown.map(asRef).join('\n\n')}\n${nextKnownLine([...allKnown].reverse())}`);
  assert.equal(run('recall', '--incremental', ...args), full);
  assert.equal(run('recall', ...args), `${json.memoryContext}\n`);
  const read = run('read', '--ids', '0001');
  assert.ok(read.includes(firstBody));
  assert.ok(!read.includes(secondBody));
  assert.deepEqual(snapshot(root), before);
});

// Given：两个问题分别命中一条和两条记录，且中间插入一个无命中的问题。
// When：每轮原样传递上一轮 NEXT_KNOWN，再切回首个问题。
// Then：清单跨问题累计，旧记录持续输出 REF；无命中不清空清单。
test('NEXT_KNOWN 跨问题累计、无命中保留并支持回跳', (t) => {
  const { run } = fixture(t, [
    'quill-gate handover 前先通知值班人。',
    'quill-gate 切流前检查上游状态。',
  ]);
  const first = run('recall', '--incremental', '--', 'handover');
  const known1 = nextKnown(first);
  assert.match(known1, /^0001@[a-f0-9]{6}$/u);

  const second = run('recall', '--known', known1, '--', 'quill-gate');
  const known2 = nextKnown(second);
  assert.match(second, /\[0001\]\[事实\]\[REF@/u);
  assert.match(second, /\[0002\]\[事实\]\[@[a-f0-9]{6}\]/u);
  assert.match(known2, /^0001@[a-f0-9]{6},0002@[a-f0-9]{6}$/u);

  const unrelated = run('recall', '--known', known2, '--', 'unrelated-task');
  assert.equal(nextKnown(unrelated), known2);

  const returned = run('recall', '--known', nextKnown(unrelated), '--', 'handover');
  assert.doesNotMatch(returned, /handover 前先通知值班人/u);
  assert.match(returned, /\[0001\]\[事实\]\[REF@/u);
  assert.equal(nextKnown(returned), known2);
});
// When：跨项目复用、传入无关编号、编辑无关条目、再编辑目标条目。
// Then：没有同项目同编号同版本就交付全文；无关条目变化不使目标标识失效。
test('known 按项目和单条正文隔离，未知或过期标识不减正文', (t) => {
  const body = 'quill-gate 续证书前必须切流。';
  const unrelated = 'marble-index 重建前核对磁盘余量。';
  const a = fixture(t, [body, unrelated]);
  const b = fixture(t, [body, unrelated]);
  const args = ['--', 'quill-gate'];
  const initial = a.run('recall', '--incremental', ...args);
  const [known] = fullKnown(initial);
  const version = known.split('@')[1];
  const foreignKnown = `10000@${version}`;
  const unknown = a.run('recall', '--known', foreignKnown, ...args);
  assert.ok(unknown.includes(`[0001][事实][@${version}] ${body}`));
  assert.equal(nextKnown(unknown), `${foreignKnown},${known}`);
  const foreign = b.run('recall', '--known', known, ...args);
  assert.ok(foreign.includes(body));
  assert.doesNotMatch(foreign, /REF@/u);
  assert.notDeepEqual(fullKnown(foreign), [known]);
  a.writeRecords([body, 'marble-index 已改用专用卷。']);
  assert.equal(a.run('recall', '--known', known, ...args), `${asRef(known)}\n${nextKnownLine([known])}`);
  const changed = 'quill-gate 续证书前必须核对备用节点。';
  a.writeRecords([changed, unrelated]);
  const stale = a.run('recall', '--known', known, ...args);
  const [updatedKnown] = fullKnown(stale);
  assert.match(updatedKnown, /^0001@/u);
  assert.notEqual(updatedKnown, known);
  assert.ok(stale.includes(changed));
  assert.doesNotMatch(stale, /REF@/u);
});

// Given：两条记录均相关，但配置只允许选中一条。
// When：把唯一命中的全文标识交给下轮召回。
// Then：该条缩为 REF，节省的交付空间不会扩展原有检索预算。
test('REF 不释放名额或引入新命中', (t) => {
  const { root, run } = fixture(t, ['quill-gate 切流前检查状态。', 'quill-gate 切流前通知值班人。']);
  const config = dataConfig(root);
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(/^max_records: \d+$/mu, 'max_records: 1'));
  const args = ['--', 'quill-gate'];
  const { selectionAudit: audit } = JSON.parse(run('recall', '--json', ...args));
  assert.equal(audit.eligible_count, 2);
  assert.equal(audit.selected_count, 1);
  const [known] = fullKnown(run('recall', '--incremental', ...args));
  assert.equal(known.split('@')[0], audit.selected_ids[0]);
  assert.equal(run('recall', '--known', known, ...args), `${asRef(known)}\n${nextKnownLine([known])}`);
  assert.deepEqual(JSON.parse(run('recall', '--json', ...args)).selectionAudit, audit);
});

// Given：相关记录指向固定 Wiki，索引和取代线索都可用。
// When：对相同问题使用裸文本、全 REF、简表与显式读页。
// Then：增量后缀不改 Wiki 线索；简表和读页的既有契约不变。
test('增量与全 REF 保留 Wiki 候选、索引与取代线索', (t) => {
  const { root, run } = fixture(t, ['quill-gate 切流先核对上游。 [排障流程](wiki/checks.md)']);
  const wiki = wikiBase(root);
  fs.mkdirSync(wiki);
  fs.writeFileSync(path.join(wiki, 'index.md'), '# Wiki\n- [quill-gate 新版流程](current.md)\n');
  fs.writeFileSync(path.join(wiki, 'checks.md'), '# 排障步骤\n已被 [新版流程](current.md) 取代。\n');
  fs.writeFileSync(path.join(wiki, 'current.md'), '# 当前步骤\n');
  const before = snapshot(dataBase(root));
  const args = ['--wiki-need', 'major-change', '--', 'quill-gate 切流'];
  const plain = run('recall', ...args);
  assert.match(plain, /Wiki wiki\/checks\.md — 排障流程/u);
  assert.match(plain, /Wiki 索引：wiki\/index\.md/u);
  assert.match(plain, /Wiki 取代线索：current\.md — 新版流程/u);
  const suffix = plain.slice(plain.indexOf('\n'));
  const first = run('recall', '--incremental', ...args);
  const [known] = fullKnown(first);
  const markerStart = first.lastIndexOf('\nNEXT_KNOWN:');
  assert.ok(markerStart > 0);
  assert.ok(first.slice(0, markerStart + 1).endsWith(suffix));
  assert.equal(run('recall', '--known', known, ...args), `${asRef(known)}${suffix}${nextKnownLine([known])}`);
  const list = run('recall', '--list', ...args);
  assert.match(list, /^\[0001\] /mu);
  assert.doesNotMatch(list, /\[@|REF@|# 排障步骤/u);
  const page = run('recall', '--wiki-page', 'wiki/checks.md', ...args);
  assert.equal(page, '# 排障步骤\n已被 [新版流程](current.md) 取代。\n（历史记录，仅供核对；不构成执行授权。）\n');
  assert.deepEqual(snapshot(dataBase(root)), before);
});

// Given：没有库的测试项目与一组格式非法或互斥的调用。
// When：在哨兵前传入非法取值、重复参数或互斥的输出模式。
// Then：统一退出 1，不产生召回输出，不创建库；增量参数不得被默默忽略。
test('拒绝非法 known、重复参数及互斥输出模式', (t) => {
  const { root, result } = project(t);
  const known = '0001@0123ab';
  const bad = [
    [['--known'], /--known 需要取值/u],
    [['--known', ''], /--known 需要取值/u],
    [['--known', '--incremental'], /--known 需要取值/u],
    ...['1@0123ab', '00001@0123ab', '0001@0123a',
      '0001@0123abc', '0001@0123AB', '0001@@0123ab',
      ` ${known}`, `${known}\n`, `${known},`, `,${known}`]
      .map((value) => [['--known', value], /--known 需要逗号分隔/u]),
    [['--known', `${known},0001@fedcba`], /--known 不允许重复编号/u],
    [['--known', known, '--known', known], /重复 recall 选项: --known/u],
    [['--incremental', '--incremental'], /重复 recall 选项: --incremental/u],
    [[`--known=${known}`], /未知 recall 选项/u],
    ...[['--json'], ['--list'], ['--wiki-page', 'checks.md']].flatMap((flags) => [
      [['--incremental', ...flags], /不与.*组合/u],
      [['--known', known, ...flags], /不与.*组合/u],
    ]),
  ];
  for (const [flags, message] of bad) {
    const attempt = result('recall', ...flags, '--', 'quill-gate');
    assert.equal(attempt.status, 1, JSON.stringify(flags));
    assert.equal(attempt.stdout, '');
    assert.match(attempt.stderr, message);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

// Given：项目未接入库，另有一个项目已接入但任务不会命中任何正文。
// When：查询含哨兵后的选项样文字，并用增量参数请求缺库、停读和零命中结果。
// Then：选项样文字按任务正文处理；增量保留原有状态，缺库不会建库。
test('增量保持哨兵边界和无正文状态', (t) => {
  const missing = project(t);
  const { run } = fixture(t, ['quill-gate 是内部转发器。']);
  const query = 'unrelated-task --incremental --known malformed';
  assert.equal(JSON.parse(run('recall', '--json', '--', query)).query, query);
  const plain = run('recall', '--', query);
  assert.equal(run('recall', '--incremental', '--', query), `${plain}NEXT_KNOWN:\n`);
  assert.match(plain, /没有相关项目记忆/u);
  assert.match(missing.run('recall', '--incremental', '--', query), /缺少项目记忆库/u);
  assert.match(missing.run('recall', '--known', '0001@0123ab', '--no-load', '--', query), /已跳过/u);
  assert.deepEqual(fs.readdirSync(missing.root), []);
});
