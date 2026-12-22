import test from 'node:test';
import assert from 'node:assert/strict';
import { selectLeanMemoryContext } from '../scripts/memory-retrieval.mjs';

const record = (id, content, extra = {}) => ({
  id, type: 'fact', status: 'active', content, positive: 0, negative: 0,
  created_at: '2026-01-01T00:00:00Z', ...extra,
});

// Given：记忆库同时存有同主体的运维记录与一条适用定义。
// When：用中英文两种定义问法走首轮选择。
// Then：只交付那条定义，保留原文、编号、类型标签与真实反馈次数。
test('定义问法只交付适用定义且保留原文与反馈', () => {
  const records = [
    record('0001', 'quill-gate 续证书前需要切流。'),
    record('0002', '[area=relay] quill-gate 是内部消息转发器。', { positive: 3, negative: 1 }),
  ];
  for (const query of ['什么是 quill-gate', 'What is quill-gate?']) {
    const result = selectLeanMemoryContext(records, {}, query);
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.records.map((item) => item.id), ['0002']);
    assert.equal(result.records[0].content, '[area=relay] quill-gate 是内部消息转发器。');
    assert.equal(result.records[0].type_label, '事实');
    assert.equal(result.records[0].positive, 3);
    assert.equal(result.records[0].negative, 1);
  }
});

// Given：正文里含有英文疑问词的无关记录，与同主体的定义并存。
// When：用「What is X」问法走首轮选择。
// Then：候选与交付都不含无关记录，说明强命中不依赖旧英文疑问词打分。
test('英文定义问法不依赖疑问词打分', () => {
  const records = [
    record('0001', 'what is the deploy checklist of the platform team'),
    record('0002', 'quill-gate 是内部消息转发器。'),
  ];
  const result = selectLeanMemoryContext(records, {}, 'What is quill-gate?');
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.records.map((item) => item.id), ['0002']);
  assert.deepEqual(result.candidates.map((item) => item.id), ['0002']);
});

// Given：两条同主体且互斥的定义，正文合计超过首轮预算。
// When：走首轮选择。
// Then：先判冲突并提示详查，不先交付其中一条，也不因预算把冲突藏起来。
test('超预算前先判冲突并提示详查', () => {
  const filler = '补充说明。'.repeat(40);
  const records = [
    record('0001', `quill-gate 是内部消息转发器。${filler}`),
    record('0002', `quill-gate 是外部流量网关。${filler}`),
  ];
  const result = selectLeanMemoryContext(records, {}, '什么是 quill-gate');
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.records, []);
  assert.deepEqual(result.candidates.map((item) => item.id), ['0001', '0002']);
});

// Given：单条强命中本身超过首轮正文预算。
// When：走首轮选择。
// Then：完整交付这一条，不截断也不补背景。
test('首条超长强命中原样独占', () => {
  const content = `quill-gate 是内部消息转发器。${'细节。'.repeat(400)}`;
  const result = selectLeanMemoryContext([record('0001', content)], {}, '什么是 quill-gate');
  assert.equal(result.status, 'ok');
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].content, content);
});

// Given：只有泛相关背景、完全没有可确认的结论。
// When：走首轮选择。
// Then：不交付正文，只给出可定位的候选简表并标明状态。
test('弱命中只给候选不给正文', () => {
  const records = [record('0001', 'quill-gate 相关历史记录若干。')];
  const result = selectLeanMemoryContext(records, {}, '什么是 quill-gate');
  assert.equal(result.status, 'weak');
  assert.deepEqual(result.records, []);
  assert.deepEqual(result.candidates.map((item) => item.id), ['0001']);
});

// Given：候选正文远长于定位简表上限。
// When：走首轮选择。
// Then：候选只给编号、类型和至多 60 个 Unicode 字符的线索并标明省略。
test('候选简表不超过 60 个 Unicode 字符并标明省略', () => {
  const records = [record('0001', `quill-gate 相关历史记录。${'后续细节'.repeat(60)}`)];
  const result = selectLeanMemoryContext(records, {}, '什么是 quill-gate');
  assert.equal(result.candidates.length, 1);
  const excerpt = result.candidates[0].excerpt;
  assert.ok([...excerpt].length <= 60, `线索长度 ${[...excerpt].length}`);
  assert.ok(excerpt.endsWith('…'));
});

// Given：读取被禁用，或库里没有贴题记录。
// When：走首轮选择。
// Then：分别给出跳过与零命中状态，且都不交付正文。
test('跳过与零命中状态可区分', () => {
  const skipped = selectLeanMemoryContext([record('0001', 'quill-gate 是内部消息转发器。')], { load_mode: 'off' }, '什么是 quill-gate');
  assert.equal(skipped.status, 'skipped');
  assert.deepEqual(skipped.records, []);
  const missed = selectLeanMemoryContext([record('0001', '无关的部署记录。')], {}, '什么是 quill-gate');
  assert.equal(missed.status, 'no-hit');
  assert.deepEqual(missed.records, []);
});
