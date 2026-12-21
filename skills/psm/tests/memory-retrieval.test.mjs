import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStructuredStore, selectMemoryContext } from '../scripts/memory-retrieval.mjs';
import { compileQuery } from '../scripts/memory-tokenizer.mjs';

const record = (id, content, extra = {}) => ({
  id, type: 'fact', status: 'active', content, positive: 0, negative: 0,
  created_at: '2026-08-01T00:00:00Z', ...extra,
});

const mixedRecords = [
  record('0001', 'zgo 近期运行稳定'),
  record('0002', 'zgo 的性能优化建议'),
  record('0003', 'zgo 证书存放目录'),
  record('0004', '[scope=zgo] 证书到期前自动续签'),
  record('0005', 'zgo2 证书自动续签'),
  record('0006', 'zgo-proxy-hy证书自动续签'),
  record('0071', '[scope=zgo] `zgo` 是跳板目标的别名'),
];
const ids = (query, records = mixedRecords) => selectMemoryContext(records, {}, query).audit.selected_ids;

// Given：定义、优化和续签属于同一个实体，其他实体也有同主题记录。
// When：中文在标识符前后连写或分开，分别走原始字符串和宿主结构化查询。
// Then：两种输入排序一致，正确主题居首，其他实体不混入。
test('mixed Chinese queries preserve scope and rank the requested topic first', () => {
  for (const [joined, spaced, first] of [
    ['zgo是什么', 'zgo 是什么', '0071'],
    ['是否需要优化zgo', '是否需要优化 zgo', '0002'],
    ['zgo的证书怎么续签', 'zgo 的证书怎么续签', '0004'],
  ]) {
    const result = ids(joined);
    assert.deepEqual(result, ids({ query: spaced }));
    assert.equal(result[0], first);
    assert.ok(!result.includes('0005') && !result.includes('0006'));
  }
  assert.deepEqual(ids('什么是ZGO'), ids('zgo是什么'));
  assert.deepEqual(ids('zgo2的证书怎么续签'), ['0005']);
  assert.deepEqual(ids('zgo3的证书怎么续签'), []);
});

// Given：项目存在带点号、连字符、下划线、数字的名称，也有相近短名。
// When：使用完整名称、名称片段、单个字母或中文夹住名称查询。
// Then：忽略大小写但不做标识符子串匹配，末尾句点不是名称的一部分。
test('identifiers have symmetric boundaries on both sides', () => {
  const records = [record('1', '使用Node.js启动。'), record('2', '记录user_id。'),
    record('3', '配置Vue3路由'), record('4', 'zgo2.'), record('5', '仅支持k命令')];
  for (const [query, expected] of [['node.js如何启动', '1'], ['user_id是什么', '2'],
    ['如何配置vue3路由', '3'], ['zgo2', '4'], ['k', '5']]) {
    assert.deepEqual(ids(query, records), [expected]);
  }
  for (const query of ['node', 'js', 'user', 'id', 'vue', 'zgo', 'go', 'zgo22']) {
    assert.deepEqual(ids(query, records), []);
  }
  assert.deepEqual(ids('ZGO-PROXY-HY的证书怎么续签'), ['0006']);
});

// Given：ICU 把续签拆成单字，或运行时没有中文 ICU 数据。
// When：查询包含整词、碎字和疑问词，正文只包含其中部分信息。
// Then：补词弱于整词、不会跨问词拼接；无 ICU 时仍能命中有效双字。
test('adjacent fragments supplement whole terms without crossing question words', () => {
  const icu = { segment: text => (text === '证书' ? [text] : [...text]).map(segment => ({ segment })) };
  const score = compileQuery('证书怎么续签', icu);
  assert.ok(score(record('1', '证书')).score > score(record('2', '续签')).score);
  assert.ok(score(record('2', '续签')).score > 0);
  assert.equal(score(record('3', '书续')).score, 0);
  const fallback = compileQuery('如何给dev的证书续签', null);
  assert.ok(fallback(record('1', 'dev 证书定期续签')).score > fallback(record('2', 'dev')).score);
  assert.equal(fallback(record('3', 'dev2 证书续签')).score, 0);
});

// Given：纯中文查询、空任务和没有有效主题的问句可能进入同一入口。
// When：检索纯中文、单字、仅问词及空输入。
// Then：仅真正空任务沿用全候选语义，问词不退化成无条件召回。
test('Chinese-only questions are distinct from empty tasks', () => {
  const records = [record('1', '证书到期前续签'), record('2', '检查库状态')];
  assert.deepEqual(ids('证书怎么续签', records), ['1']);
  assert.deepEqual(ids('库', records), ['2']);
  assert.deepEqual(ids('怎么', records), []);
  assert.deepEqual(ids('', records), ['1', '2']);
});

/**
 * Given：一条高历史分但与任务无关的记录，以及一条低历史分但关键词相关的记录
 * When：以 relevant 模式按 deployment 任务检索
 * Then：只选择相关记录，历史分不能绕过相关性门槛
 * 防回归：高分无关记忆污染 Agent 上下文
 */
test('relevance outranks unrelated historical score', () => {
  const result = selectMemoryContext([
    record('0001', '数据库迁移历史经验', { positive: 99, negative: 0 }),
    record('0002', 'deployment 发布前必须运行 smoke test', { positive: 0, negative: 1 }),
  ], { load_mode: 'relevant', max_context_tokens: 1000, max_records: 5 }, { query: 'deployment smoke' });

  assert.deepEqual(result.records.map((item) => item.id), ['0002']);
  assert.equal(result.audit.excluded['low-relevance'], 1);
  assert.doesNotMatch(JSON.stringify(result.audit), /数据库迁移/);
});

/**
 * Given：候选包含 review/disabled、低可信、陈旧和超预算记录
 * When：执行带状态、门槛和 token/record 预算的检索
 * Then：非法状态不进入上下文，选中记录与估算 token 均不超过预算
 * 防回归：预算只作为提示而未真正限制 payload，或策展状态被自动加载
 */
test('filters state and scores and enforces both budgets', () => {
  const result = selectMemoryContext([
    record('0001', 'api deployment smoke check', { positive: 0, negative: 0 }),
    record('0002', 'api deployment stale check', { positive: 9, negative: 0, created_at: '2020-01-01T00:00:00Z' }),
    record('0003', 'api deployment review check', { status: 'review', positive: 99 }),
    record('0004', 'api deployment disabled check', { status: 'disabled', positive: 99 }),
  ], { load_mode: 'relevant', max_context_tokens: 20, max_records: 1, min_confidence: 0.6, min_freshness: 0.2 }, { query: 'api deployment' });

  assert.ok(result.records.length <= 1);
  assert.ok(result.audit.estimated_tokens <= 20);
  assert.equal(result.audit.excluded['status-review'], 1);
  assert.equal(result.audit.excluded['status-disabled'], 1);
  assert.ok(result.audit.excluded.stale || result.audit.excluded['low-confidence']);
});

/**
 * Given：两个分组中均有相关候选，第一分组拥有更多高分记录
 * When：max_records 小于第一分组候选总量
 * Then：选择结果覆盖多个分组，不让单一分组垄断预算
 * 防回归：排序实现忽略 diversity，导致同主题上下文挤占全部名额
 */
test('diversity prevents one group from monopolising records', () => {
  const result = selectMemoryContext([
    record('0001', 'deploy api one', { group: 'ops', positive: 10 }),
    record('0002', 'deploy api two', { group: 'ops', positive: 9 }),
    record('0003', 'deploy api three', { group: 'docs', positive: 0 }),
  ], { load_mode: 'relevant', max_context_tokens: 1000, max_records: 2 }, { query: 'deploy api' });

  assert.deepEqual(new Set(result.records.map((item) => item.group)), new Set(['ops', 'docs']));
});

/**
 * Given：自动加载策略为 off，候选正文中包含唯一 sentinel
 * When：执行选择函数
 * Then：返回空上下文且 audit 不包含正文
 * 防回归：关闭策略仅隐藏提示词，仍将 sentinel 注入 Agent payload
 */
test('off mode never returns sentinel body', () => {
  const result = selectMemoryContext([record('0001', 'OFF_MODE_SENTINEL')], { load_mode: 'off' }, { query: 'sentinel' });

  assert.deepEqual(result.records, []);
  assert.equal(result.memoryContext, '');
  assert.doesNotMatch(JSON.stringify(result.audit), /OFF_MODE_SENTINEL/);
});

/**
 * Given：CLI inspect 返回完整结构化 store JSON
 * When：解析 inspect 输出
 * Then：保留 records 供 retrieval 使用；非 JSON 输出被拒绝
 * 防回归：误把人读 read 输出或任意日志当作结构化候选来源
 */
test('structured inspect parsing is strict', () => {
  assert.equal(parseStructuredStore('{"records":[]}').records.length, 0);
  assert.throws(() => parseStructuredStore('[0001][事实] body'), /结构化|JSON/);
});
