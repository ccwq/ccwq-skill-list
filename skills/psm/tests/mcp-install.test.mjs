import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planMcpInstall, applyMcpInstall } from '../scripts/mcp-install.mjs';
import { runInvocation } from '../scripts/psm-entry.mjs';

function project(t) {
  // 临时夹具统一使用 psm-mcp-test-*，用例结束即清理。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "psm-mcp-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// Given：三端的空项目；When：预览、确认并重跑；Then：只写目标文件，一致配置不重复写。
test('installs all client targets and keeps the library untouched', (t) => {
  for (const [client, expected] of [['claude-code', '.mcp.json'], ['pi', '.pi/mcp.json'], ['codex', `.codex/psm-mcp.${process.platform === 'win32' ? 'ps1' : 'sh'}`]]) {
    const root = project(t);
    const options = { client, projectRoot: root };
    const plan = planMcpInstall(options);
    assert.equal(plan.status, 'ready');
    assert.equal(plan.path, expected);
    assert.deepEqual(fs.readdirSync(root), []);
    assert.equal(applyMcpInstall({ ...options, revision: plan.revision }).status, 'installed');
    assert.equal(planMcpInstall(options).status, 'already-installed');
    assert.deepEqual(fs.readdirSync(root), [expected.split('/')[0]]);
    if (client === 'codex') assert.match(fs.readFileSync(path.join(root, expected), 'utf8'), /--config.*mcp_servers\.psm-local/);
    else assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, expected), 'utf8')).mcpServers['psm-local'], plan.entry);
  }
});

// Given：已有另一个服务；When：已批准的预览过期再尝试写入；Then：拒绝，重新确认后只合并 PSM。
test('binds approval to the original bytes and preserves other settings', (t) => {
  const root = project(t);
  const file = path.join(root, '.mcp.json');
  const original = { extra: true, mcpServers: { unrelated: { command: 'other' } } };
  fs.writeFileSync(file, JSON.stringify(original));
  const options = { client: 'claude-code', projectRoot: root };
  const first = planMcpInstall(options);
  original.extra = false;
  fs.writeFileSync(file, JSON.stringify(original));
  assert.throws(() => applyMcpInstall({ ...options, revision: first.revision }), /重新预览/);
  const fresh = planMcpInstall(options);
  applyMcpInstall({ ...options, revision: fresh.revision });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    ...original, mcpServers: { ...original.mcpServers, 'psm-local': fresh.entry },
  });
});

// Given：有同名服务、无效配置或目录链接；When：预览；Then：停止且不披露旧条目内容。
test('blocks conflicts, malformed JSON and linked config directories', (t) => {
  const root = project(t);
  const file = path.join(root, '.mcp.json');
  const original = '{"mcpServers":{"psm-local":{"command":"other","env":{"SECRET":"fixture-secret"}}}}';
  fs.writeFileSync(file, original);
  const options = { client: 'claude-code', projectRoot: root };
  const plan = planMcpInstall(options);
  assert.equal(plan.status, 'conflict');
  assert.doesNotMatch(JSON.stringify(plan), /fixture-secret/);
  assert.throws(() => applyMcpInstall({ ...options, revision: 'wrong' }), /重新预览/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  fs.writeFileSync(file, '{broken');
  assert.throws(() => planMcpInstall(options), /合法 JSON/);
  fs.symlinkSync(project(t), path.join(root, '.pi'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => planMcpInstall({ ...options, client: 'pi' }), /拒绝跟随链接/);
});

// Given：显式安装开关；When：单用或与任务混用；Then：只路由安装，混用被拒且不探测库。
test('routes install-mcp only as a standalone flag', async () => {
  const options = { runCli: () => assert.fail('安装分流不应运行记忆 CLI') };
  assert.equal((await runInvocation('--install-mcp', options)).route, 'install-mcp');
  for (const invocation of ['--install-mcp task', '--setup --install-mcp', '--install-mcp --no-load-session']) {
    assert.equal((await runInvocation(invocation, options)).route, 'refuse');
  }
});
