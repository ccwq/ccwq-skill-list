/**
 * Deterministic, body-safe context retrieval for MemorySession.
 *
 * This module intentionally contains no filesystem or shell access. The host
 * supplies structured records obtained through the memory CLI and receives a
 * bounded selection plus a body-free audit.
 */

import { compileQuery } from './memory-tokenizer.mjs';

export const RETRIEVAL_VERSION = 'retrieval-v1';

// These are explicit compatibility defaults for older config.yaml files. They
// are deliberately bounded and use relevant mode; they never mean implicit
// "all" loading when a task supplies searchable context.
export const DEFAULT_RETRIEVAL = Object.freeze({
  load_mode: 'relevant',
  max_context_tokens: 4096,
  max_records: 24,
  min_confidence: 0,
  min_utility: 0,
  min_freshness: 0,
});

const LOAD_MODES = new Set(['off', 'relevant', 'all']);
const TYPE_LABEL = Object.freeze({
  experience: '经验', pitfall: '避坑', decision: '决策', constraint: '约束', fact: '事实',
});
const TASK_TEXT_FIELDS = ['query', 'goal', 'objective', 'description', 'title', 'task'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const integer = (value) => Number.isSafeInteger(value);

function invalid(name, message) {
  throw new TypeError(`${name} ${message}`);
}

export function normaliseRetrievalOptions(value, name = 'retrieval') {
  if (value === undefined || value === null) return { ...DEFAULT_RETRIEVAL };
  if (!isObject(value)) invalid(name, '必须是对象');
  const result = { ...DEFAULT_RETRIEVAL };
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(DEFAULT_RETRIEVAL, key)) invalid(name, `含未知键: ${key}`);
    result[key] = value[key];
  }
  if (!LOAD_MODES.has(result.load_mode)) invalid(`${name}.load_mode`, '必须为 off、relevant 或 all');
  for (const key of ['max_context_tokens', 'max_records']) {
    if (!integer(result[key]) || result[key] < 1 || result[key] > 10000000) invalid(`${name}.${key}`, '必须是 1..10000000 的安全整数');
  }
  for (const key of ['min_confidence', 'min_utility', 'min_freshness']) {
    if (!finite(result[key]) || result[key] < 0 || result[key] > 1) invalid(`${name}.${key}`, '必须是 0..1 的数字');
  }
  return result;
}

/** Parse the JSON returned by `memory.mjs inspect` without accepting bodies from logs. */
export function parseStructuredStore(output) {
  let value;
  try { value = JSON.parse(String(output || '').trim()); } catch (error) {
    throw new Error(`结构化 memory inspect 输出非法: ${error.message}`);
  }
  const model = isObject(value?.model) ? value.model : value;
  if (!isObject(model) || !Array.isArray(model.records)) throw new Error('结构化 memory inspect 缺少 records');
  return model;
}

function taskText(task) {
  if (typeof task === 'string') return task;
  if (!isObject(task)) return '';
  const values = [];
  for (const key of TASK_TEXT_FIELDS) if (typeof task[key] === 'string') values.push(task[key]);
  for (const key of ['keywords', 'tags']) {
    if (Array.isArray(task[key])) values.push(task[key].join(' '));
    else if (typeof task[key] === 'string') values.push(task[key]);
  }
  return values.join(' ');
}

function projectedRatio(positive, negative) {
  const p = integer(positive) && positive >= 0 ? positive : 0;
  const n = integer(negative) && negative >= 0 ? negative : 0;
  // A beta(1,1) prior prevents one lucky event from dominating long history.
  return (p + 1) / (p + n + 2);
}

function freshness(record, nowMs) {
  if (finite(record.freshness)) return clamp(record.freshness);
  if (record.type === 'decision' || record.type === 'constraint') return 1;
  const date = record.last_verified_at || record.lastVerifiedAt || record.last_scored_at
    || record.updated_at || record.created_at;
  const at = Date.parse(String(date || ''));
  if (!Number.isFinite(at)) return 0.5;
  const ageDays = Math.max(0, (nowMs - at) / 86400000);
  const halfLife = record.type === 'fact' ? 45 : 90;
  return clamp(Math.exp(-Math.LN2 * ageDays / halfLife));
}

// Metadata is optional and never contributes to the base eligibility score.
// 规格 L138 冻结：标签不参与 rank 排序；boost 字段只读观测，恒为 0。
// tag_matches 仍保留为宿主可读的命中归因，但不影响排序、预算或门槛。
function tags(value) {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : [];
  return [...new Set(values.filter((tag) => typeof tag === 'string'
    && tag.length <= 128 && /^[a-z0-9][a-z0-9_-]*(:[a-z0-9][a-z0-9_.-]*)?$/.test(tag)))];
}

function tagSignals(record, task, base) {
  const requested = tags(isObject(task) ? task.tags : undefined);
  const query = (typeof task === 'string' ? task : isObject(task)
    ? TASK_TEXT_FIELDS.map((key) => typeof task[key] === 'string' ? task[key] : '').join('\n') : '').toLowerCase();
  const pairs = /[a-z0-9][a-z0-9_-]*[:=][a-z0-9][a-z0-9_.-]*/g;
  const queryTags = new Set((query.match(pairs) || []).map((tag) => tag.replace('=', ':')));
  const recordTags = tags(record.tags);
  const matched = recordTags.filter((tag) => requested.includes(tag)).length;
  const queryMatched = recordTags.filter((tag) => queryTags.has(tag)).length;
  // 只读观测：命中计数保留给 audit，不改变排序。boost 恒为 0，
  // 避免任何「标签加权改变 rank」的回归路径。
  return { matched, queryMatched,
    totalMatched: recordTags.filter((tag) => requested.includes(tag) || queryTags.has(tag)).length, boost: 0 };
}

function metrics(record, task, nowMs, rel) {
  const confidence = finite(record.confidence)
    ? clamp(record.confidence)
    : projectedRatio(record.positive, record.negative);
  const utility = finite(record.utility)
    ? clamp(record.utility)
    : projectedRatio(record.positive, record.negative);
  const fresh = freshness(record, nowMs);
  // Relevance is intentionally the dominant term; it cannot be rescued by a
  // high historical score because zero-relevance candidates are filtered.
  const tag = tagSignals(record, task, rel);
  // 规格 L138：tag.boost 不参与 rank，保留 rel/confidence/utility/freshness 的既有权重。
  const rank = rel.score * 0.55 + confidence * 0.2 + utility * 0.15 + fresh * 0.1;
  return { ...rel, confidence, utility, freshness: fresh, rank, tag };
}

export function estimateTokens(text) {
  // Conservative deterministic upper bound for environments without a tokenizer.
  return Math.ceil(String(text || '').length / 3);
}

function contextLine(record) {
  const label = TYPE_LABEL[record.type] || String(record.type || '记忆');
  return `[${record.id}][${label}] ${record.content}`;
}

function countReason(excluded, reason) {
  excluded[reason] = (excluded[reason] || 0) + 1;
}

function safeRecord(record, calculated) {
  const source = {
    kind: 'memory-store',
    evidence_events: integer(record.event_count) && record.event_count >= 0 ? record.event_count : 0,
  };
  if (typeof record.last_scored_at === 'string' && record.last_scored_at) source.last_scored_at = record.last_scored_at;
  return Object.freeze({
    id: String(record.id), type: String(record.type), type_label: TYPE_LABEL[record.type] || String(record.type),
    status: 'active', group: record.group ?? null, content: String(record.content).trim(),
    ...(tags(record.tags).length ? { tags: Object.freeze(tags(record.tags)) } : {}),
    record_version: typeof record.record_version === 'string' ? record.record_version : undefined,
    confidence: calculated.confidence, utility: calculated.utility, freshness: calculated.freshness,
    relevance: calculated.score, source_summary: source,
  });
}

/**
 * Select bounded context records. The returned audit never contains record
 * content or arbitrary input fields.
 */
export function selectMemoryContext(records, options = {}, task = {}, now = Date.now()) {
  const config = normaliseRetrievalOptions(options);
  const excluded = {};
  const sourceRecords = Array.isArray(records) ? records : [];
  const audit = {
    strategy_version: RETRIEVAL_VERSION, mode: config.load_mode,
    candidate_count: sourceRecords.length, eligible_count: 0, selected_count: 0,
    estimated_tokens: 0, max_context_tokens: config.max_context_tokens, max_records: config.max_records,
    excluded, excluded_reason_counts: excluded,
    diversity: { groups: 0, max_per_group: null }, selected_ids: [],
  };
  if (config.load_mode === 'off') {
    for (const record of sourceRecords) countReason(excluded, record?.status === 'review' || record?.status === 'disabled' ? `status-${record.status}` : 'policy-off');
    return { records: [], memoryContext: '', audit };
  }

  const candidates = rankedCandidates(sourceRecords, config, task, now, excluded);
  audit.eligible_count = candidates.length;

  const groups = new Map();
  for (const candidate of candidates) {
    const key = candidate.record.group || '__ungrouped__';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }
  audit.diversity.groups = groups.size;
  const maxPerGroup = groups.size > 1 ? Math.max(1, Math.ceil(config.max_records / Math.min(groups.size, 3))) : config.max_records;
  audit.diversity.max_per_group = maxPerGroup;
  const selected = [];
  const groupCounts = new Map();
  let estimated = 0;
  let progress = true;
  while (selected.length < config.max_records && progress) {
    progress = false;
    for (const [group, list] of groups) {
      if (selected.length >= config.max_records) break;
      if ((groupCounts.get(group) || 0) >= maxPerGroup) {
        while (list.length && list[0].__seen) list.shift();
        continue;
      }
      const candidate = list.find((item) => !item.__seen);
      if (!candidate) continue;
      candidate.__seen = true;
      const addTokens = estimateTokens(selected.length ? `${candidate.line}\n\n` : candidate.line);
      if (estimated + addTokens > config.max_context_tokens) { countReason(excluded, 'budget'); continue; }
      selected.push(candidate); estimated += addTokens;
      groupCounts.set(group, (groupCounts.get(group) || 0) + 1);
      progress = true;
    }
  }
  for (const candidate of candidates) {
    if (!candidate.__seen) {
      const group = candidate.record.group || '__ungrouped__';
      if ((groupCounts.get(group) || 0) >= maxPerGroup && groups.size > 1) countReason(excluded, 'diversity-cap');
      else countReason(excluded, 'budget');
    }
  }
  audit.selected_count = selected.length;
  audit.estimated_tokens = estimated;
  const output = selected.map(({ record, calculated }) => safeRecord(record, calculated));
  audit.selected_ids = output.map((item) => item.id);
  // Optional numeric-only attribution, in selected_ids order. Omit it entirely
  // for legacy inputs so existing body-free audit snapshots remain identical.
  if (sourceRecords.some((record) => tags(record?.tags).length)) {
    audit.tag_matches = selected.map(({ calculated: { tag } }) => ({
      matched: tag.totalMatched, task: tag.matched, query_pair: tag.queryMatched,
      boost: tag.boost,
    }));
  }
  return { records: output, memoryContext: selected.map((candidate) => candidate.line).join('\n\n'), audit };
}

function rankedCandidates(sourceRecords, config, task, now, excluded, relevanceText) {
  const relevance = compileQuery(relevanceText ?? taskText(task));
  const candidates = [];
  for (const record of sourceRecords) {
    if (!isObject(record) || !record.id || !record.type || typeof record.content !== 'string' || !record.content.trim()) {
      countReason(excluded, 'invalid-record'); continue;
    }
    if (record.status !== 'active') { countReason(excluded, `status-${record.status || 'unknown'}`); continue; }
    const calculated = metrics(record, task, now, relevance(record));
    if (config.load_mode === 'relevant' && calculated.hasTask && calculated.score <= 0) { countReason(excluded, 'low-relevance'); continue; }
    if (calculated.confidence < config.min_confidence) { countReason(excluded, 'low-confidence'); continue; }
    if (calculated.utility < config.min_utility) { countReason(excluded, 'low-utility'); continue; }
    if (calculated.freshness < config.min_freshness) { countReason(excluded, 'stale'); continue; }
    candidates.push({ record, calculated, line: contextLine(record) });
  }
  return candidates.sort((a, b) => b.calculated.rank - a.calculated.rank || String(a.record.id).localeCompare(String(b.record.id)));
}

// 自动交付采用保守的句面证据；不确定的自然语言仍可通过候选简表定位。
// 定义问句分三支命名捕获，便于按语言分支取主体，避免英文疑问词被当成主体。
const DEFINITION_QUERY = /^(?:什么(?:叫|是)\s*(?<zhLead>.+?)|(?<zhTail>.+?)\s*(?:是什么|指什么|是什么意思|的定义(?:是什么)?)|(?:what(?:'s|\s+is|\s+are)?|define|definition\s+of)\s+(?<en>.+?))[?？。.!！\s]*$/iu;
const DEFINITION_CLAIM = /^\s*(?:[:：]\s*|(?:并非|不是|不指|is\s+not\b|does\s+not\s+mean\b)\s*|(?:是|指的是|指|代表|用于|is\b|are\b|means\b|refers to\b)\s*)(.+)/iu;
const INCIDENT = /(?:报(?:错)?|错误|故障|失败|超时|连不上|异常|崩溃|卡住|error|fail(?:ed|ure)?|timeout|not working|crash)/iu;
const ACTION = /(?:先|核对|检查|确认|验证|查看|排查|不要|应|可(?:以|能)|因为|导致|则|若|如果|需要|须|建议|通过|表示|说明|不(?:能|代表)|check|verify|inspect|requires?|caus(?:es|ed)|means|should|try|restart|use|avoid)/iu;
const NEXT_STEP = /(?:先|核对|检查|确认|验证|查看|排查|不要|需要|须|建议|check|verify|inspect|requires?|should|try|restart|use|avoid)/iu;
const SCOPE = /(?:^|\s|[，,;；])(?:仅适用(?:于)?|只适用(?:于)?|适用(?:环境|版本)|仅限|only (?:on|in))\s*[:：]?\s*([^\s，,;；。]+)/iu;
const VERSION_TOKEN = /\bv?\d+(?:\.\d+)+\b/giu;
const ENV_TOKEN = /生产环境|测试环境|预发环境|开发环境|\b(?:prod(?:uction)?|staging|development)\b/giu;
const REPLACEMENT = /(?:取代|替代|替换|supersedes?|replaces?)\s*[#[]?(\d{4,})|(?:已)?被\s*[#[]?(\d{4,})\]?\s*(?:取代|替代|替换)|superseded by\s*[#[]?(\d{4,})/giu;

const plain = (text) => text.replace(/^(?:\[[^\]\n]+=[^\]\n]+\]\s*)+/u, '').replace(/[`*]/gu, '').normalize('NFKC').toLowerCase().trim();
const escapePattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tokenPattern = (value) => new RegExp(`(?<![a-z0-9_.-])${escapePattern(value)}(?![a-z0-9_.-])`, 'iu');
const normalizedClaim = (text) => text.replace(/\[[^\]]+\]\([^)]*\)/gu, '').replace(/[\p{P}\p{Z}\s]+/gu, '');
const identifiers = (text) => (text.match(/[a-z0-9_]+(?:[.-][a-z0-9_]+)*/giu) || [])
  .filter((word) => !/^(?:what|the|is|are|on|in|for|at|with|and|how|why|to|a|an|error|failed|failure|timeout|crash)$/iu.test(word));

function applies(query, body) {
  const scope = body.match(SCOPE)?.[1];
  if (scope && !tokenPattern(scope).test(query)) return false;
  for (const expression of [VERSION_TOKEN, ENV_TOKEN]) {
    const requested = query.match(expression);
    const stated = body.match(expression);
    if (requested?.length && stated?.length && !requested.some((value) => stated.includes(value))) return false;
  }
  return true;
}

function supersededIds(candidates) {
  const existing = new Set(candidates.map(({ record }) => String(record.id)));
  const old = new Set();
  for (const { record } of candidates) {
    for (const [, replaces, replacedBy, english] of plain(record.content).matchAll(REPLACEMENT)) {
      if (replaces && replaces !== record.id && existing.has(replaces)) old.add(replaces);
      if ((replacedBy || english) !== record.id && existing.has(replacedBy || english)) old.add(record.id);
    }
  }
  return old;
}

function definitionEvidence(subject, body) {
  const start = new RegExp(`^(?:在[^，,:：]{1,24}[，,:：]\\s*)?(?:${escapePattern(subject)})\\s*`, 'iu');
  const match = body.match(start);
  if (!match) return null;
  const definition = body.slice(match[0].length).match(DEFINITION_CLAIM);
  if (!definition) return null;
  const [sentence, predicate] = definition;
  const claim = normalizedClaim(predicate.split(/[。；;]|，(?:用于|可|支持)|,\s+(?:which|used)/iu)[0]);
  if (!claim) return null;
  return { claim, negative: /^(?:并非|不是|不指|is\s+not\b|does\s+not\s+mean\b)/iu.test(sentence.trim()) };
}

function incidentEvidence(query, body) {
  const ids = identifiers(query);
  const codes = ids.filter((id) => /^(?:[45]\d\d|e[a-z][a-z0-9_]+|[a-z]+[-_]\d+)$/iu.test(id));
  const subjects = ids.filter((id) => !codes.includes(id));
  if (!subjects.every((id) => tokenPattern(id).test(body)) || !codes.every((code) => tokenPattern(code).test(body))) return null;
  const symptoms = query.match(/连不上|超时|失败|崩溃|卡住|拒绝连接|断连|timeout|crash/giu) || [];
  if (!codes.length && symptoms.length && !symptoms.some((symptom) => body.includes(symptom))) return null;
  if (!codes.length && !symptoms.length && !INCIDENT.test(body)) return null;
  if (!subjects.length && !codes.length && compileQuery(query)({ content: body }).score < 0.6) return null;
  const clause = body.split(/[。；;\n]/u).find((part) => NEXT_STEP.test(part))
    || body.split(/[。；;\n]/u).find((part) => ACTION.test(part));
  if (!clause) return null;
  const marker = clause.match(/(?:不要|不应|禁止|不得|do not|never|avoid|应(?:当|先)?|需要|必须|先|should|must)\s*(.{2,})/iu);
  const actionText = marker?.[1] || clause;
  const claim = normalizedClaim(actionText.split(/[，,：:]|\s+(?:because|before|after)\b/iu)[0]);
  if (!claim) return null;
  return { claim, negative: /^(?:不要|不应|禁止|不得|do not|never|avoid)/iu.test(marker?.[0] || '') };
}

function equivalentClaim(a, b) {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.includes(short);
}

// --list 的线索长度上限（Unicode 码点），省略必须标明。
const EXCERPT_LIMIT = 60;
const excerptOf = (content) => {
  const chars = [...String(content ?? '')];
  return chars.length <= EXCERPT_LIMIT ? chars.join('') : `${chars.slice(0, EXCERPT_LIMIT - 1).join('')}…`;
};

export function selectLeanMemoryContext(records, options = {}, task = {}, now = Date.now()) {
  const config = normaliseRetrievalOptions(options);
  if (config.load_mode === 'off') return { records: [], candidates: [], status: 'skipped' };
  const query = plain(taskText(task));
  const definition = query.match(DEFINITION_QUERY);
  const subject = (definition?.groups?.zhLead || definition?.groups?.zhTail || definition?.groups?.en || '')
    .trim().replace(/^(?:请问|the\s+)/iu, '');
  // 强命中以主体为焦点打分：英文疑问词（what/define）不进入相关性分母，
  // 否则「What is X」会因为疑问词拉低主体得分而被当成弱命中。
  const focus = subject || query;
  const ranked = rankedCandidates(Array.isArray(records) ? records : [], config, task, now, {}, focus);
  const toRecord = ({ record }) => ({ id: String(record.id), type_label: TYPE_LABEL[record.type] || record.type,
    content: record.content, positive: record.positive || 0, negative: record.negative || 0 });
  const candidates = ranked.filter(({ calculated }) => calculated.score > 0)
    .map(({ record }) => ({ id: String(record.id), type_label: TYPE_LABEL[record.type] || record.type,
      excerpt: excerptOf(record.content) }));
  const incident = INCIDENT.test(query) || /\b[45]\d\d\b/u.test(query);
  const applicable = ranked.filter(({ record, calculated }) => calculated.score > 0 && applies(query, plain(record.content)));
  const old = supersededIds(applicable);
  const strong = applicable.flatMap((candidate) => {
    if (old.has(candidate.record.id)) return [];
    const body = plain(candidate.record.content);
    const evidence = subject ? definitionEvidence(subject, body) : incident ? incidentEvidence(query, body) : null;
    return evidence ? [{ candidate, ...evidence }] : null;
  }).filter(Boolean);
  // 冲突须在任何排名裁剪或预算之前检查。同一主张的正负相反，或同一术语
  // 出现不能判为同义的肯定定义，都留给宿主定向核实。
  for (const [i, a] of strong.entries()) {
    if (strong.slice(i + 1).some((b) => {
      const same = equivalentClaim(a.claim, b.claim);
      return same ? a.negative !== b.negative : Boolean(subject && !a.negative && !b.negative);
    })) return { records: [], candidates, status: 'conflict' };
  }

  const selected = [];
  let size = 0;
  for (const item of strong) {
    if (subject && item.negative) continue;
    if (selected.some((prev) => equivalentClaim(prev.claim, item.claim))) continue;
    const length = [...item.candidate.record.content].length;
    if (selected.length && size + length > 800) continue;
    selected.push(item);
    size += length;
    if (subject || selected.length >= 5 || size >= 800) break;
  }
  return { records: selected.map(({ candidate }) => toRecord(candidate)), candidates,
    status: selected.length ? 'ok' : candidates.length ? 'weak' : 'no-hit' };
}

export const retrieveMemoryContext = selectMemoryContext;
export const estimateTokenCount = estimateTokens;
export const validateRetrievalConfig = normaliseRetrievalOptions;

export default selectMemoryContext;
