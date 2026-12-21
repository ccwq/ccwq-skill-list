/** 检索只对查询做中文分词。正文保留连续汉字供词面匹配，避免 ICU 在不同上下文切出不同边界。 */
const HAN = /\p{Script=Han}+/gu;
const IDENTIFIER = /[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu;
const QUESTION = /是什么|什么是|为什么|怎么办|怎么|如何|是否|需要|什么|的/gu;
const MAX_PAIRS = 32;
let segmenter;

function identifiers(text) {
  // 先隔离汉字，避免 ICU 拆散 Node.js、user_id、proxy-hy 等标识符。
  return new Set(text.replace(HAN, ' ').match(IDENTIFIER) || []);
}

function chineseSegmenter() {
  if (segmenter === undefined) {
    const Segmenter = globalThis.Intl?.Segmenter;
    segmenter = Segmenter?.supportedLocalesOf('zh').length
      ? new Segmenter('zh', { granularity: 'word' }) : null;
  }
  return segmenter;
}

function addPairs(text, pairs) {
  let previous = '';
  for (const char of text) {
    if (pairs.size >= MAX_PAIRS) break;
    if (previous) pairs.add(previous + char);
    previous = char;
  }
}

export function compileQuery(text, icu) {
  text = text.toLowerCase();
  const ids = identifiers(text);
  const runs = text.match(HAN) || [];
  const words = new Set();
  const pairs = new Set();
  if (runs.length && icu === undefined) icu = chineseSegmenter();
  for (const run of runs) {
    for (const part of run.split(QUESTION)) {
      if (!part) continue;
      if (!icu) {
        addPairs(part, pairs);
        continue;
      }
      // 仅给连续碎字补词，不跨问词、标点或完整词拼接。
      let fragments = '';
      for (const { segment } of icu.segment(part)) {
        if ([...segment].length === 1) {
          fragments += segment;
        } else {
          addPairs(fragments, pairs);
          fragments = '';
          words.add(segment);
        }
      }
      addPairs(fragments, pairs);
    }
  }
  for (const word of words) pairs.delete(word);
  if (!ids.size && !words.size && !pairs.size) {
    // 单字或纯问词仍按原文查询，不能被误判为空任务而加载整个库。
    for (const run of runs) words.add(run);
  }
  const singleId = ids.size === 1 && runs.length > 0;
  // 只在纯定义问题中为“标识符 + 定义句”增加一个匹配信号，不按记录类型或项目特例排序。
  const [id] = ids;
  const definition = singleId && /是什么|什么是/u.test(text) && !words.size && !pairs.size
    ? new RegExp(`(?:^|[^\\p{L}\\p{N}_.-]|\\p{Script=Han})${id.replaceAll('.', '\\.')}\\s*(?:是|指的是|代表|用于)`, 'u')
    : null;
  const total = ids.size + words.size + pairs.size * 0.5 + Number(Boolean(definition));

  return (record) => {
    if (!total) return { score: 0.5, hasTask: false };
    const body = record.content.toLowerCase();
    const candidate = [record.type, record.group, body].filter(Boolean).join(' ').toLowerCase();
    let score = 0;
    if (ids.size) {
      const tokens = identifiers(candidate);
      for (const id of ids) if (tokens.has(id)) score++;
      // 单实体中文问题不能仅凭同主题命中别的实体。多关键词任务仍可部分匹配。
      if (singleId && !score) return { score: 0, hasTask: true };
    }
    for (const word of words) if (candidate.includes(word)) score++;
    for (const pair of pairs) if (candidate.includes(pair)) score += 0.5;
    if (definition?.test(body.replace(/[`*]/g, ''))) score++;
    return { score: score / total, hasTask: true };
  };
}
