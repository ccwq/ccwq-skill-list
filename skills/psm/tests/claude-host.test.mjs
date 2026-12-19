import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('../scripts/claude-host.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../runtime-dist/psm-cli.js', import.meta.url));
const evidence = '隔离项目：探针实际读回';
const page = '# 探针\n\n先读取当前项目配置。\n';
const snippet = '- [探针](probe.md)';
const conclusion = { type: 'fact', content: '探针先读取当前项目配置。', evidence, verified: true, isNew: true, conflictFree: true };

const fixtures = new Map();

async function connect(t, root, { elicitation = true } = {}) {
  const child = spawn(process.execPath, [server], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  fixtures.set(root, async () => { child.stdin.end(); await exited; });
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const receive = async () => {
    const { value, done } = await lines.next();
    assert.equal(done, false, '宿主必须返回 MCP 消息');
    return JSON.parse(value);
  };
  let id = 0;
  const request = (method, params) => send({ id: ++id, method, params });
  const call = (name, args = {}) => request('tools/call', { name, arguments: args });
  const result = async () => {
    const response = await receive();
    assert.equal(response.id, id);
    return JSON.parse(response.result.content[0].text);
  };
  request('initialize', { protocolVersion: '2025-11-25', capabilities: elicitation ? { elicitation: { form: {} } } : {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal((await receive()).result.protocolVersion, '2025-11-25');
  send({ method: 'notifications/initialized' });
  return { send, receive, call, result, currentId: () => id };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-claude-host-'));
  t.after(async () => {
    await fixtures.get(root)?.();
    fixtures.delete(root);
    fs.rmSync(root, { recursive: true });
  });
  execFileSync(process.execPath, [cli, 'init', '--project-root', root]);
  return root;
}

const proposals = {
  candidates: [conclusion],
  wikiPages: [{ path: 'probe.md', content: page, evidence, indexUpdates: [{ path: 'index.md', snippet }] }],
};

// Given：真实有效库、短判断与 Wiki 页各一项；宿主可收原生表单响应。
// When：受信通道只选 Wiki，再通过新的任务读取固定索引与页。
// Then：待确认时零写，只落页及列出的索引，短判断与账本字节不变；按需可回读。
test('Claude host approves only the selected Wiki and reads it back', { timeout: 15000 }, async (t) => {
  const root = fixture(t);
  const host = await connect(t, root);
  const read = (file) => fs.readFileSync(path.join(root, '.psm', file));
  const before = [read('memory.md'), read('evidence.jsonl')];
  host.call('begin', { invocation: '验证探针' });
  assert.equal((await host.result()).route, 'task');
  host.call('finish', proposals);
  const form = await host.receive();
  assert.equal(form.method, 'elicitation/create');
  assert.ok(form.params.message.includes(conclusion.content));
  assert.ok(form.params.message.includes('probe.md'));
  assert.ok(form.params.message.includes(snippet));
  assert.equal(form.params.message.includes('confirm_token'), false);
  assert.equal(fs.existsSync(path.join(root, '.psm/wiki')), false);
  assert.deepEqual([read('memory.md'), read('evidence.jsonl')], before);
  host.send({ id: form.id, result: { action: 'accept', content: { wiki_1: true, short_1: false } } });
  const applied = await host.result();
  assert.equal(applied.wiki.items[0].status, 'written');
  assert.equal(applied.memory.items[0].status, 'declined');
  assert.equal(read('wiki/probe.md').toString(), page);
  assert.equal(read('wiki/index.md').toString(), `${snippet}\n`);
  assert.deepEqual([read('memory.md'), read('evidence.jsonl')], before);
  host.call('finish', proposals);
  assert.equal((await host.result()).status, 'no-active-task');
  host.call('begin', { invocation: '先前探针的步骤是什么？', wikiNeed: 'procedure' });
  assert.equal((await host.result()).route, 'task');
  host.call('read_wiki');
  assert.equal((await host.result()).content, `${snippet}\n`);
  host.call('read_wiki', { link: 'probe.md' });
  assert.equal((await host.result()).content, page);
});

// Given：客户端未声明原生确认能力。
// When：模型试图在 finish 参数中代填批准，随后发起正常收尾。
// Then：都不能落盘，无跨轮句柄；提示词不能代替宿主的确认。
test('Claude host rejects model-supplied approval and writes nothing without a host decision', { timeout: 15000 }, async (t) => {
  const root = fixture(t);
  const host = await connect(t, root, { elicitation: false });
  host.call('begin', { invocation: '无批准探针' });
  await host.result();
  host.call('finish', { ...proposals, confirmed: true });
  assert.equal((await host.result()).status, 'invalid-arguments');
  host.call('finish', proposals);
  assert.equal((await host.result()).status, 'confirmation-unavailable');
  host.call('finish', proposals);
  assert.equal((await host.result()).status, 'no-active-task');
  assert.equal(fs.existsSync(path.join(root, '.psm/wiki')), false);
});

// Given：真实预览已发给宿主，Wiki 仍未建。
// When：客户端取消收尾请求，随后迟到的表单回复仍试图选中 Wiki。
// Then：取消使该轮失效，迟到回复与重复收尾均不能写。
test('Claude host discards a cancelled round and ignores its late reply', { timeout: 15000 }, async (t) => {
  const root = fixture(t);
  const host = await connect(t, root);
  host.call('begin', { invocation: '取消探针' });
  await host.result();
  host.call('finish', proposals);
  const form = await host.receive();
  assert.equal(form.method, 'elicitation/create');
  host.send({ method: 'notifications/cancelled', params: { requestId: host.currentId() } });
  host.send({ id: form.id, result: { action: 'accept', content: { wiki_1: true } } });
  assert.equal((await host.result()).status, 'declined');
  host.call('finish', proposals);
  assert.equal((await host.result()).status, 'no-active-task');
  assert.equal(fs.existsSync(path.join(root, '.psm/wiki')), false);
});
