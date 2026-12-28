import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const source = fileURLToPath(new URL('..', import.meta.url));
const skill = fileURLToPath(new URL('../../../skills/psm/', import.meta.url));
const commandArg = (value) => process.platform === 'win32' ? `"${value}"` : value;

// Given：没有 Skill 安装的隔离项目和专用 npm 缓存。
// When：离线打包并通过本地 tarball 运行 npx；再用安装后的命令读取、召回并打开查看器服务。
// Then：包只含 wrapper 与单文件运行时；npx 帮助与核心一致，裸召回和 --lean 输出相同正文，查看器读取同一库。
test('offline npm pack and installed PSM CLI work without a Skill installation', { timeout: 30000 }, async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-npm-test-'));
  console.log(`PSM npm test fixture: ${fixture}`);
  const project = path.join(fixture, 'memory project');
  const native = process.platform === 'win32';
  const env = { ...process.env, npm_config_cache: path.join(fixture, 'cache'), npm_config_offline: 'true' };
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(fixture, 'package.json'), '{"private":true}\n');
  const children = [];
  // Windows 通过 cmd 运行 npm 自带的 shim；这里的参数全部是受控测试值。
  const npm = (command, args) => execFileSync(native ? 'cmd.exe' : command,
    native ? ['/d', '/c', command, ...args] : args, { cwd: fixture, env, encoding: 'utf8', timeout: 12000, windowsVerbatimArguments: native });
  const packaged = (script, args, options = {}) => execFileSync(process.execPath, [script, ...args], { cwd: project, encoding: 'utf8', timeout: 8000, ...options });
  const start = (script, ...args) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: fixture, stdio: ['pipe', 'pipe', 'pipe'] });
    child.on('error', () => {});
    const closed = new Promise((resolve) => child.once('close', resolve));
    const watchdog = setTimeout(() => child.kill(), 5000);
    child.stderr.resume();
    children.push({ child, closed, watchdog });
    return { child, lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() };
  };
  try {
    const [pack] = JSON.parse(npm('npm', ['pack', commandArg(path.resolve(source)), '--offline', '--json']));
    const tarball = path.join(fixture, pack.filename);
    const files = pack.files.map(({ path }) => path);
    assert.equal(pack.name, '@ccwq/psm');
    assert.ok(files.includes('vendor/runtime-dist/psm-cli.js'));
    assert.ok(files.every((name) => /^(README\.md|package\.json|bin\/psm\.mjs|vendor\/runtime-dist\/psm-cli\.js)$/.test(name)));
    assert.equal(fs.existsSync(path.join(source, 'vendor')), false);
    const portableArgs = ['--offline', '--yes', '--package', commandArg(tarball), '--', 'psm'];
    assert.equal(npm('npx', [...portableArgs, '--version']).trim(), pack.version);
    const overview = npm('npx', [...portableArgs, '--help']);
    const core = (args) => packaged(path.join(skill, 'runtime-dist/psm-cli.js'), args);
    assert.ok(overview.includes(core(['--help']).trimEnd()));
    assert.match(overview, /--view-memory/);
    assert.match(overview, /--version/);
    assert.doesNotMatch(overview, /--mcp/);
    npm('npm', ['install', '--offline', '--ignore-scripts', '--no-package-lock', commandArg(tarball)]);
    const moduleRoot = path.join(fixture, 'node_modules/@ccwq/psm');
    const manifest = JSON.parse(fs.readFileSync(path.join(moduleRoot, 'package.json'), 'utf8'));
    assert.equal(manifest.repository.url, 'git+https://github.com/ccwq/ccwq-skill-list.git');
    assert.equal(manifest.repository.directory, 'clients/psm');
    const bin = path.join(moduleRoot, 'bin/psm.mjs');
    assert.ok(fs.existsSync(path.join(fixture, 'node_modules/.bin', native ? 'psm.cmd' : 'psm')));
    assert.deepEqual(fs.readFileSync(path.join(moduleRoot, 'vendor/runtime-dist/psm-cli.js')), fs.readFileSync(path.join(skill, 'runtime-dist/psm-cli.js')));
    const run = (args, opts) => packaged(bin, args, opts);
    for (const args of [[], ['help'], ['-h'], ['--help']]) assert.equal(run(args), overview);
    for (const args of [['help', 'recall'], ['wiki', 'save', '-h']]) assert.equal(run(args), core(args));
    assert.equal(run(['--view-memory', '--help']), core(['preview', '--help']));
    assert.equal(JSON.parse(run(['library-status'])).state, 'missing');
    assert.equal(fs.existsSync(path.join(project, '.psm')), false);
    run(['init', '--no-gitignore']);
    run(['add', '--type', 'fact'], { input: 'npmfixture 是本地验收夹具。' });
    run(['add', '--type', 'fact'], { input: 'npmfixture 部署前核对环境。' });
    assert.match(run(['read']), /npmfixture/);
    const readHelp = run(['read', '--help']);
    assert.equal(readHelp, core(['read', '--help']));
    assert.doesNotMatch(readHelp, /npmfixture/);
    assert.doesNotMatch(run(['recall', '--', '--help']), /用法：/);
    const bare = run(['recall', '--', 'npmfixture有哪些历史经验']);
    // 裸命令默认输出正文文本，不再返回 JSON。
    assert.throws(() => JSON.parse(bare), '裸命令应为纯文本');
    const { memoryContext } = JSON.parse(run(['recall', '--json', '--', 'npmfixture有哪些历史经验']));
    assert.match(memoryContext, /部署前核对环境/);
    assert.equal(bare, `${memoryContext}\n`);
    assert.equal(run(['recall', '--lean', '--', 'npmfixture有哪些历史经验']), bare);
    assert.deepEqual(fs.readdirSync(project), ['.psm']);

    const viewer = start(bin, '--view-memory', '--no-open', '--project-root', project);
    const url = new URL((await viewer.lines.next()).value.replace('PSM_VIEWER_URL: ', ''));
    assert.equal(url.hostname, '127.0.0.1');
    const token = new URLSearchParams(url.hash.slice(1)).get('token');
    const response = await fetch(new URL('/api/snapshot', url), { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /npmfixture/);
  } finally {
    for (const { child, closed, watchdog } of children) {
      clearTimeout(watchdog);
      child.kill();
      await closed;
    }
    // Windows 上刚退出的 npm/查看器子进程可能仍持有句柄，rmSync 会瞬时 EPERM；
    // 交给 Node 的重试机制处理，避免清理失败把整条验收判成失败。
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
