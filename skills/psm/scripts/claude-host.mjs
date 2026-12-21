// Claude Code stdio adapter. Only a reply on the MCP elicitation channel can
// select entries; tool arguments never carry approvals or confirmation handles.
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createSessionState, runInvocation } from './psm-entry.mjs';
import { dataRootIdentity } from './data-root.mjs';
import { extractWikiLink, resolveWikiLink } from './wiki-recall.mjs';

const objectSchema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const string = { type: 'string' };
const beginSchema = objectSchema({ invocation: string, implicit: { type: 'boolean' }, wikiNeed: { enum: ['short', 'procedure', 'major-change'] } }, ['invocation']);
const proposalList = { type: 'array', items: { type: 'object' } };
const finishSchema = objectSchema({ candidates: proposalList, wikiPages: proposalList });
const wikiSchema = objectSchema({ link: string });
const tools = [
  { name: 'begin', description: 'Start PSM from raw slash arguments or an implicit task; return bounded recall and policy.', inputSchema: beginSchema },
  { name: 'read_wiki', description: 'Read the fixed Wiki index (no link) or a Markdown link from that index or the recalled topic. Only for procedure and major-change tasks.', inputSchema: wikiSchema },
  { name: 'finish', description: 'Submit verified content proposals (candidates and wikiPages). PSM shows a native selection form and applies only the host response. Do not send approvals or use this for scoring.', inputSchema: finishSchema },
];
const validArgs = (args, schema) => args && typeof args === 'object' && !Array.isArray(args)
  && schema.required.every((key) => Object.hasOwn(args, key))
  && Object.entries(args).every(([key, value]) => {
    if (!Object.hasOwn(schema.properties, key)) return false;
    const rule = schema.properties[key];
    if (rule.enum) return rule.enum.includes(value);
    return rule.type === 'array' ? Array.isArray(value) && value.every((item) => item && typeof item === 'object' && !Array.isArray(item))
      : typeof value === rule.type;
  });

function shortOptions(items) {
  return items.flatMap((item, i) => {
    const label = `short_${i + 1}`;
    const text = item.diff ? `${item.diff.before}\n→ ${item.diff.after}` : item.content;
    const options = [{ label, title: `短判断 ${i + 1}`, text: `${text}\n依据：${JSON.stringify(item.evidence)}`, item }];
    if (item.linkless_content && !extractWikiLink(item.linkless_content)) {
      options.push({ label: `${label}_linkless`, title: `短判断 ${i + 1} 的无链接备用版本`, text: item.linkless_content, item, fallback: true });
    }
    return options;
  });
}

function wikiOptions(items) {
  return items.map((item, i) => ({ label: `wiki_${i + 1}`, title: `Wiki ${i + 1}：${item.path}`,
    text: `${item.content}\n依据：${JSON.stringify(item.evidence)}\n索引追加：${JSON.stringify(item.indexUpdates)}`, item }));
}

async function finish(task, args, ask) {
  // Prompt hosts cannot vouch for scoring evidence. Deletion stays in the
  // standalone manual flow, outside this combined content form.
  const candidates = (args.candidates ?? []).filter((item) => item.kind !== 'delete');
  const preview = await task.session.endTask({ candidates, wikiPages: args.wikiPages });
  const short = shortOptions(preview.savePreview?.items ?? []);
  const wiki = wikiOptions(preview.wikiPreview?.items ?? []);
  const fields = [...short, ...wiki];
  if (!fields.length) return { status: 'no-proposals', skipped: [...(preview.savePreview?.skipped ?? []), ...(preview.wikiPreview?.skipped ?? [])] };
  if (!ask) return { status: 'confirmation-unavailable' };
  const reply = await ask({
    message: 'PSM 收尾：仅写入你勾选的项。无链接备用版本须单独勾选。\n\n' + fields.map(({ title, text }) => `${title}\n${text}`).join('\n\n'),
    requestedSchema: { type: 'object', properties: Object.fromEntries(fields.map(({ label, title }) => [label, { type: 'boolean', title, default: false }])) },
  });
  if (reply?.action !== 'accept' || !reply.content || Array.isArray(reply.content) || typeof reply.content !== 'object') return { status: 'declined' };
  const selected = (option) => Object.hasOwn(reply.content, option.label) && reply.content[option.label] === true;
  const approvedWiki = wiki.filter(selected).map(({ item }) => item);
  const firstWiki = await task.session.applyWikiConfirmations(approvedWiki);
  const partialKeys = new Set(firstWiki.items.filter(({ status }) => status === 'partial-failure').map(({ key }) => key));
  let wikiResult = firstWiki;
  if (partialKeys.size) {
    // 只在同一工具调用中重试一次原先获准的索引，句柄不离开当前轮次。
    const retry = await task.session.applyWikiConfirmations(approvedWiki.filter(({ key }) => partialKeys.has(key)));
    const retried = new Map(retry.items.filter(({ key }) => partialKeys.has(key)).map((item) => [item.key, item]));
    const items = firstWiki.items.map((item) => retried.get(item.key) ?? item);
    const counts = Object.fromEntries(Object.keys(firstWiki.counts).map((status) => [status, 0]));
    for (const { status } of items) counts[status] = (counts[status] ?? 0) + 1;
    wikiResult = { ...firstWiki, items, counts };
  }
  const incomplete = new Set(wikiResult.items.filter(({ status }) => !['written', 'already-done'].includes(status)).map(({ key }) => key));
  const blockedLinks = [];
  const confirmed = [];
  for (const option of short.filter(({ fallback }) => !fallback)) {
    const { item } = option;
    const fallback = short.find((other) => other.item === item && other.fallback);
    const link = extractWikiLink(item.content);
    if (selected(option)) {
      const resolution = link && resolveWikiLink(task.session.memoryPath(), link.link, { projectRoot: task.session.projectRoot });
      const target = resolution?.followable && path.relative(path.join(path.dirname(task.session.memoryPath()), 'wiki'), resolution.realTarget);
      const canonical = (value) => path.posix.normalize(value.replaceAll('\\', '/'));
      if (!link || (task.session.confirmationLibraryMatches() && target
        && ![...incomplete].some((key) => canonical(key.slice(5)) === canonical(target)))) {
        confirmed.push(item);
        continue;
      }
      blockedLinks.push(item.key);
    }
    if (fallback && selected(fallback)) confirmed.push({ ...item, content: item.linkless_content, use_linkless_fallback: true });
  }
  const memory = await task.session.applyConfirmations(confirmed);
  return { status: 'complete', wiki: wikiResult, memory, blockedLinks };
}

function readWiki(task, link) {
  if (!task || task.wiki.skipped || task.wiki.need === 'short' || !task.rootIdentity
    || task.rootIdentity !== dataRootIdentity(task.session.projectRoot)) return { status: 'wiki-unavailable' };
  const source = link ?? 'index.md';
  const relative = link !== undefined && !task.indexLinks.has(link) ? task.wiki.pages.find((page) => page.link === link)?.link : `wiki/${source}`;
  if (!relative) return { status: 'wiki-unavailable' };
  const target = resolveWikiLink(task.session.memoryPath(), relative, { projectRoot: task.session.projectRoot });
  if (!target.followable || path.extname(target.realTarget).toLowerCase() !== '.md') return { status: 'wiki-unavailable' };
  const content = fs.readFileSync(target.realTarget, 'utf8');
  if (link === undefined) {
    task.indexLinks = new Set(Array.from(content.matchAll(/\[[^\]\n]+\]\(([^)\s]+)\)/g), (match) => match[1]));
  }
  return { status: 'read', path: source, content, executionAuthorized: false };
}

const projectRoot = fs.realpathSync(process.argv[2] ?? process.cwd());
const readOnly = process.argv[3] === '--read-only';
const sessionState = createSessionState();
const recallState = {};
const pending = new Map();
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
let task;
let supportsForm = false;
let initialized = false;
let busy = false;
let requestId = 0;

function ask(callId, params) {
  return new Promise((resolve) => {
    const id = `psm-confirm-${++requestId}`;
    pending.set(id, { callId, resolve });
    send({ id, method: 'elicitation/create', params });
  });
}

async function call(callId, { name, arguments: args = {} } = {}) {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool || !validArgs(args, tool.inputSchema)) return { status: 'invalid-arguments' };
  if (busy) return { status: 'busy' };
  busy = true;
  try {
    if (name === 'begin') {
      const result = await runInvocation(args.invocation, { projectRoot, sessionState, recallState, implicit: args.implicit, wikiNeed: args.wikiNeed });
      const { route, payload, result: decision, session } = result;
      if (session) task = { session, wiki: payload.wiki, rootIdentity: dataRootIdentity(projectRoot), indexLinks: new Set() };
      return { route, decision, payload, confirmationAvailable: supportsForm };
    }
    if (name === 'read_wiki') return readWiki(task, args.link);
    if (!task) return { status: 'no-active-task' };
    const active = task;
    task = null;
    return await finish(active, args, supportsForm ? (params) => ask(callId, params) : null);
  } finally {
    busy = false;
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message?.jsonrpc !== '2.0') return;
  const { id, method, params } = message;
  if (!method) {
    const request = pending.get(id);
    if (request) {
      pending.delete(id);
      request.resolve(message.result);
    }
    return;
  }
  if (method === 'notifications/cancelled') {
    for (const [key, { callId, resolve }] of pending) {
      if (callId !== params?.requestId) continue;
      pending.delete(key);
      resolve(null);
    }
    return;
  }
  if (id == null) return;
  if (method === 'initialize' && !initialized) {
    const form = params?.capabilities?.elicitation;
    supportsForm = !readOnly && Boolean(form && (Object.hasOwn(form, 'form') || !Object.hasOwn(form, 'url')));
    initialized = true;
    send({ id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'psm', version: '1.0.0' }, capabilities: { tools: {}, resources: {} } } });
  } else if (initialized && (method === 'resources/list' || method === 'resources/templates/list')) {
    const key = method === 'resources/list' ? 'resources' : 'resourceTemplates';
    send({ id, result: { [key]: [] } });
  } else if (method === 'ping') {
    send({ id, result: {} });
  } else if (initialized && method === 'tools/list') {
    send({ id, result: { tools } });
  } else if (initialized && method === 'tools/call') {
    try {
      const result = await call(id, params);
      send({ id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
    } catch (error) {
      send({ id, result: { isError: true, content: [{ type: 'text', text: error.message }] } });
    }
  } else {
    send({ id, error: { code: -32601, message: 'Unsupported method' } });
  }
});
input.once('close', () => {
  for (const { resolve } of pending.values()) resolve(null);
  pending.clear();
  task = null;
});
