import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const distribution = path.resolve(here, '../runtime-dist/psm-cli.js');
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'psm-bundle-'));
const record = (id, content, status = 'active') => `<!-- <psm id="${id}" type="fact" status="${status}" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n${content}\n`;
const store = (next = '0002') => `<!-- <psm-store version="1" next_id="${next}" group_dimension="" /> -->\n`;

/** 把发行产物复制到一个空目录：目录里没有任何源码、文档或依赖。 */
function isolatedRuntime() {
  const dir = temp();
  const file = path.join(dir, 'psm-cli.js');
  fs.copyFileSync(distribution, file);
  return { dir, file };
}

/** 在指定 cwd 里运行单文件产物。 */
function runIn(cwd, file, ...argv) {
  return execFileSync(process.execPath, [file, ...argv], { encoding: 'utf8', cwd, env: { ...process.env, PSM_QUIET: '1' } });
}

function runFailIn(cwd, file, ...argv) {
  try { runIn(cwd, file, ...argv); return null; } catch (error) { return error; }
}

/**
 * Given：一个只含单文件产物的空目录，没有 skill 源码、参考文档或 node_modules
 * When：执行 init / add / read / cache / validate
 * Then：全部命令可用，目录里只出现记忆数据与运行产物
 * 防回归：单文件产物暗中依赖相邻源码或第三方依赖
 */
test('single file runs every command without the skill directory', () => {
  const { dir, file } = isolatedRuntime();
  runIn(dir, file, 'init');
  const body = path.join(dir, 'conclusion.txt');
  fs.writeFileSync(body, '单文件运行时可用');

  assert.equal(runIn(dir, file, 'add', '--type', 'fact', '--content-file', body).trim(), '0001');
  assert.match(runIn(dir, file, 'read'), /单文件运行时可用/);
  assert.match(runIn(dir, file, 'validate'), /PSM_VALID/);
  // 工单10：cache 写子命令在单文件产物里同样退役（报停、零写入）；
  // cache list 只读复核可用（无 cache.jsonl 时 count 0）。
  assert.match(String(runFailIn(dir, file, 'cache', 'add', '--op', 'add', '--record-type', 'fact', '--content-file', body, '--source', 'test')), /退役/);
  assert.match(String(runFailIn(dir, file, 'cache', 'apply', '--id', 'x', '--decision', 'write')), /退役/);
  assert.match(runIn(dir, file, 'cache', 'list'), /count/);

  // 目录里除了记忆数据，没有源码、模块树、查看器产物或暂存文件（写子命令已退役）。
  const base = path.join(dir, '.psm');
  assert.equal(fs.existsSync(path.join(dir, '.project-self-memory')), false);
  const files = fs.readdirSync(base)
    .filter((name) => fs.statSync(path.join(base, name)).isFile())
    .sort();
  assert.deepEqual(files, ['config.yaml', 'evidence.jsonl', 'memory.md']);
  assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(base, 'view-memoery.js')), false);
});

/**
 * Given：三种模块制式的消费项目（无 package 配置 / CommonJS / ESM）
 * When：在每个项目里启动同一个单文件产物
 * Then：三种制式都能初始化并读取，不要求消费项目修改模块配置
 * 防回归：交付物只在一种模块制式下可运行
 */
test('single file runs under no package, CommonJS and ESM projects', () => {
  const cases = [
    { name: 'no-package', manifest: null },
    { name: 'commonjs', manifest: { type: 'commonjs' } },
    { name: 'esm', manifest: { type: 'module' } },
  ];
  for (const item of cases) {
    const dir = path.join(temp(), item.name);
    fs.mkdirSync(dir, { recursive: true });
    if (item.manifest) fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(item.manifest));
    const file = path.join(dir, 'psm-cli.js');
    fs.copyFileSync(distribution, file);
    runIn(dir, file, 'init');
    fs.writeFileSync(path.join(dir, '.psm', 'memory.md'), store('0002') + record('0001', `${item.name} 制式可用`));
    assert.match(runIn(dir, file, 'read'), new RegExp(`${item.name} 制式可用`), `${item.name} 应可运行`);
  }
});

/**
 * Given：项目运行时分别部署在旧库和新库目录下
 * When：从无关 cwd 启动且不带 --project-root
 * Then：操作该运行时所属项目的记忆库
 * 防回归：项目副本在别的目录启动时误读写当前目录的记忆
 */
test('a deployed runtime binds to its own project regardless of cwd', () => {
  const elsewhere = temp();
  for (const slot of ['.project-self-memory', '.psm']) {
    const project = temp();
    const source = path.join(project, slot, 'psm-cli.js');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.copyFileSync(distribution, source);
    runIn(project, source, 'init');
    const memory = path.join(project, slot, 'memory.md');
    fs.writeFileSync(memory, store('0002') + record('0001', '绑定项目记忆'));

    const out = execFileSync(process.execPath, [source, 'read'], { encoding: 'utf8', cwd: elsewhere });
    assert.match(out, /绑定项目记忆/, slot);
  }
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

/**
 * Given：部署在项目 A 的运行时副本
 * When：显式指定项目 B
 * Then：显式参数优先，运行时绑定不生效
 * 防回归：运行时绑定压过用户显式指定的项目
 */
test('an explicit project root overrides the runtime binding', () => {
  const bound = temp();
  const boundFile = path.join(bound, '.project-self-memory', 'psm-cli.js');
  fs.mkdirSync(path.dirname(boundFile), { recursive: true });
  fs.copyFileSync(distribution, boundFile);
  runIn(bound, boundFile, 'init');

  const explicit = temp();
  runIn(bound, boundFile, 'init', '--project-root', explicit);
  fs.writeFileSync(path.join(explicit, '.psm', 'memory.md'), store('0002') + record('0001', '显式项目记忆'));
  fs.writeFileSync(path.join(bound, '.project-self-memory', 'memory.md'), store('0002') + record('0001', '绑定项目记忆'));

  const out = execFileSync(process.execPath, [boundFile, 'read', '--project-root', explicit], { encoding: 'utf8' });
  assert.match(out, /显式项目记忆/);
  assert.doesNotMatch(out, /绑定项目记忆/);
});

/**
 * Given：带空格与中文的项目路径
 * When：在该目录启动单文件产物并读写记忆
 * Then：路径被正确解析，记忆库落在同一个目录
 * 防回归：路径转义或编码处理错误导致写错库
 */
test('paths with spaces and Chinese characters are handled', () => {
  const dir = path.join(temp(), '项目 目录 with space');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'psm-cli.js');
  fs.copyFileSync(distribution, file);
  runIn(dir, file, 'init');
  const body = path.join(dir, '结 论.txt');
  fs.writeFileSync(body, '空格与中文路径可用');
  assert.equal(runIn(dir, file, 'add', '--type', 'fact', '--content-file', body).trim(), '0001');
  assert.match(runIn(dir, file, 'read'), /空格与中文路径可用/);
  assert.ok(fs.existsSync(path.join(dir, '.psm', 'memory.md')));
});

/**
 * Given：项目里的运行时副本是指向全局产物的符号链接
 * When：在无关 cwd 启动该链接
 * Then：不绑定到该项目（链接不冒充项目独立副本），落到启动 cwd 的记忆库
 * 防回归：链接被当成项目副本，误读写别的项目的记忆
 */
test('a symlinked runtime does not pretend to be a project copy', () => {
  const project = temp();
  const link = path.join(project, '.project-self-memory', 'psm-cli.js');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(distribution, link);

  const elsewhere = temp();
  runIn(elsewhere, link, 'init');
  assert.ok(fs.existsSync(path.join(elsewhere, '.psm', 'memory.md')));
  assert.equal(fs.existsSync(path.join(project, '.project-self-memory', 'memory.md')), false);
});

/**
 * Given：项目在 A 目录，正文文件在启动 cwd 下用相对路径给出
 * When：运行时绑定 A 项目并用相对 --content-file 写入
 * Then：正文按启动 cwd 解析，不因项目绑定被改写成相对记忆目录
 * 防回归：新增项目绑定后，相对输入路径被重新解释到别处
 */
test('relative content files stay relative to the launch cwd', () => {
  const project = temp();
  const deployed = path.join(project, '.project-self-memory', 'psm-cli.js');
  fs.mkdirSync(path.dirname(deployed), { recursive: true });
  fs.copyFileSync(distribution, deployed);
  runIn(project, deployed, 'init');

  const workdir = temp();
  fs.writeFileSync(path.join(workdir, 'conclusion.txt'), '相对路径正文');
  const out = execFileSync(process.execPath, [deployed, 'add', '--type', 'fact', '--content-file', 'conclusion.txt'], { encoding: 'utf8', cwd: workdir });
  assert.equal(out.trim(), '0001');
  assert.match(fs.readFileSync(path.join(project, '.project-self-memory', 'memory.md'), 'utf8'), /相对路径正文/);
});

/**
 * Given：项目里没有 memory.md 的目录
 * When：启动 preview 并读取快照
 * Then：只读诊断说明缺库，且不隐式初始化或写入任何文件
 * 防回归：预览把「检查」变成「建库」
 */
test('preview on a missing store stays read-only and never initialises', async () => {
  const dir = temp();
  const file = path.join(dir, 'psm-cli.js');
  fs.copyFileSync(distribution, file);
  const before = fs.readdirSync(dir).sort();

  const child = spawn(process.execPath, [file, 'preview', '--no-open'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  const url = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(Error(`启动超时: ${out}`)), 15000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const match = out.match(/PSM_VIEWER_URL: (\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.on('exit', (code) => reject(Error(`提前退出 code=${code}: ${out}`)));
  });
  try {
    const parsed = new URL(url);
    const res = await fetch(`http://127.0.0.1:${parsed.port}/api/snapshot`, { headers: { Authorization: `Bearer ${parsed.hash.replace('#token=', '')}` } });
    const snap = await res.json();
    assert.equal(snap.read_only, true);
    assert.ok(snap.diagnostics.some((item) => /memory\.md/.test(item.message)));
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
  } finally { child.kill(); }
});

/**
 * Given：preview 与 CLI 同时指向同一个记忆库
 * When：CLI 先写入一条记录，再用 preview 之前取到的 store_revision 提交编辑
 * Then：preview 返回 409 冲突，磁盘保留 CLI 的写入结果；旧槽出现后即使用最新版本也拒写
 * 防回归：两个写入方互相覆盖，或查看器在库选址变化后继续写已不再使用的库
 */
test('preview and CLI share one store and one concurrency contract', async () => {
  const { dir, file } = isolatedRuntime();
  runIn(dir, file, 'init');
  fs.writeFileSync(path.join(dir, '.psm', 'memory.md'), store('0002') + record('0001', '原文'));

  const child = spawn(process.execPath, [file, 'preview', '--no-open'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  const url = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(Error(`启动超时: ${out}`)), 15000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const match = out.match(/PSM_VIEWER_URL: (\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.on('exit', (code) => reject(Error(`提前退出 code=${code}: ${out}`)));
  });
  try {
    const parsed = new URL(url);
    const token = parsed.hash.replace('#token=', '');
    const base = `http://127.0.0.1:${parsed.port}`;
    const snapshot = await fetch(`${base}/api/snapshot`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
    const revision = snapshot.store_revision;

    // CLI 侧写入：走既有锁、备份与原子替换。
    const body = path.join(dir, 'cli-write.txt');
    fs.writeFileSync(body, 'CLI 写入的结论');
    runIn(dir, file, 'add', '--type', 'fact', '--content-file', body);

    // preview 用陈旧 revision 提交 → 409，磁盘保留 CLI 的结果。
    const stale = await fetch(`${base}/api/records/0001`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ store_revision: revision, content: 'preview 覆盖', type: 'fact', status: 'active' }),
    });
    assert.equal(stale.status, 409);
    const onDisk = fs.readFileSync(path.join(dir, '.psm', 'memory.md'), 'utf8');
    assert.match(onDisk, /CLI 写入的结论/);
    assert.doesNotMatch(onDisk, /preview 覆盖/);

    // 旧槽出现后，当前库身份变化；即使用最新正文版本也不能写原来的新库。
    const latest = await fetch(`${base}/api/snapshot`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.json());
    const legacy = path.join(dir, '.project-self-memory');
    fs.mkdirSync(legacy);
    const drift = await fetch(`${base}/api/records/0001`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ store_revision: latest.store_revision, content: '目录漂移后的编辑', type: 'fact', status: 'active' }),
    });
    assert.equal(drift.status, 409);
    assert.deepEqual(fs.readdirSync(legacy), []);
    assert.equal(fs.readFileSync(path.join(dir, '.psm', 'memory.md'), 'utf8'), onDisk);
  } finally { child.kill(); }
});

/**
 * Given：一个已被占用的端口
 * When：用该端口启动 preview
 * Then：明确失败退出并报告端口占用，不留下后台服务
 * 防回归：端口冲突被静默吞掉，用户以为服务已起
 */
test('preview fails clearly when the port is taken', async () => {
  const { dir, file } = isolatedRuntime();
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  const port = holder.address().port;
  try {
    const error = runFailIn(dir, file, 'preview', '--port', String(port));
    assert.ok(error, '端口被占用时 preview 应当失败退出');
    assert.match(String(error.stderr), /PSM_VIEWER_ERROR/);
    assert.match(String(error.stderr), /端口被占用/);
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
});
