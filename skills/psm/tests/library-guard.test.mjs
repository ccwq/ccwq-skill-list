import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySession } from '../scripts/memory-session.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-guard-'));
  tempRoots.add(root);
  return root;
};
// 每个用例结束后清掉自己的临时项目根：夹具不留在系统临时目录里。
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});
const library = (root) => path.join(root, '.project-self-memory');
// 选址感知夹具（工单 14）：init 后 CLI 经统一选址选库——新项目落 .psm/、已有
// 旧目录沿用旧槽。夹具写入必须跟随实际选中目录，不得假设固定路径。
// 实现：探测两个槽位中实际含 memory.md 的那一个；都不存在时回退旧槽
// （供「init 之前」布置夹具的用例，此时选址本来就选旧槽）。
const dataBase = (root) => {
  const legacy = path.join(root, '.project-self-memory');
  const fresh = path.join(root, '.psm');
  if (fs.existsSync(path.join(fresh, 'memory.md'))) return fresh;
  return legacy;
};
const memoryFile = (root) => path.join(dataBase(root), 'memory.md');
const configFile = (root) => path.join(dataBase(root), 'config.yaml');
const ledgerFile = (root) => path.join(dataBase(root), 'evidence.jsonl');

/** 运行一次 CLI，保留退出码与 stdout/stderr，不因非零退出码抛错。 */
function attempt(root, ...argv) {
  try {
    const stdout = execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8' });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    return { status: error.status ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

/** 递归快照一个目录的内容，用于证明「没有隐式创建或修改」。 */
function snapshotTree(dir) {
  const out = {};
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { out[key] = '<dir>'; walk(full, key); }
      else out[key] = fs.readFileSync(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}

/**
 * Given：一个还没有 .project-self-memory/ 目录的项目根
 * When：对它执行一次普通读操作
 * Then：报告「未使用项目记忆」并给出接入方法，目录保持原样，库目录不被隐式创建
 * 防回归：普通读把「查看记忆」变成「隐式建库」
 */
test('a normal read of a missing library creates nothing and reports no memory in use', () => {
  const root = temp();
  const before = fs.readdirSync(root).sort();

  const result = attempt(root, 'read');

  assert.equal(result.status, 0, `读操作不应中断任务：${result.stderr}`);
  assert.match(result.stdout, /未使用项目记忆/);
  assert.match(result.stdout, /接入/);
  assert.deepEqual(fs.readdirSync(root).sort(), before, '库目录不得被隐式创建');
  assert.equal(fs.existsSync(library(root)), false);
});

/**
 * Given：项目根里已有一个空的 .project-self-memory/ 目录
 * When：执行一次普通读操作
 * Then：与「目录不存在」同样按未使用项目记忆处理，并给出接入方法；目录仍为空
 * 防回归：空目录被当成已接入的库，或被自动补齐成有效库
 */
test('an empty library directory is reported as missing and is never filled in', () => {
  const root = temp();
  fs.mkdirSync(library(root));

  const result = attempt(root, 'read');

  assert.equal(result.status, 0, `空目录不应中断任务：${result.stderr}`);
  assert.match(result.stdout, /未使用项目记忆/);
  assert.match(result.stdout, /接入/);
  assert.deepEqual(fs.readdirSync(library(root)), [], '空库目录不得被自动补齐');
});

/**
 * Given：缺库的项目根
 * When：查询只读的 library-status
 * Then：报告 missing 且不可写，项目目录里没有任何文件产生
 * 防回归：状态查询本身变成建库动作
 */
test('library-status reports the missing state without touching the project', () => {
  const root = temp();
  const before = snapshotTree(root);

  const result = attempt(root, 'library-status');

  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.state, 'missing');
  assert.equal(status.writable, false);
  assert.match(status.notice, /未使用项目记忆/);
  assert.deepEqual(snapshotTree(root), before, '状态查询不得写入任何文件');
});

/**
 * Given：缺库的项目根
 * When：执行普通写操作（add 与 config set）
 * Then：一律被拒绝并指出未使用项目记忆；项目目录仍然为空
 * 防回归：写路径把普通任务变成隐式建库
 */
test('ordinary writes on a missing library are refused and create nothing', () => {
  const root = temp();
  const body = path.join(root, 'body.txt');
  fs.writeFileSync(body, '待写入的结论');

  const added = attempt(root, 'add', '--type', 'fact', '--content-file', body);
  const configured = attempt(root, 'config', 'set', '--auto-load', 'true');

  assert.notEqual(added.status, 0, '缺库时写正文必须被拒绝');
  assert.match(added.stderr, /未使用项目记忆/);
  assert.notEqual(configured.status, 0, '缺库时写配置必须被拒绝');
  assert.match(configured.stderr, /未使用项目记忆/);
  assert.equal(fs.existsSync(library(root)), false, '被拒绝的写操作不得留下库目录');
});

/**
 * Given：一个连项目根都不存在的路径
 * When：执行一次普通读操作
 * Then：仍按未使用项目记忆处理，且不创建任何层级的目录
 * 防回归：读操作沿路径补建父目录
 */
test('a missing parent directory is not created by an ordinary read', () => {
  const root = path.join(temp(), '未建', '子目录');
  const result = attempt(root, 'read');

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /未使用项目记忆/);
  assert.equal(fs.existsSync(path.dirname(root)), false, '父目录不得被隐式创建');
});

/**
 * Given：已显式接入但还没有任何记录的库
 * When：查询库状态并做一次无命中的检索
 * Then：状态是有效库；检索正常返回空结果而不报错
 * 防回归：零记录被误判成缺库
 */
test('a zero-record library is valid and a search with no hit still succeeds', () => {
  const root = temp();
  attempt(root, 'init');

  const status = JSON.parse(attempt(root, 'library-status').stdout);
  const read = attempt(root, 'read');
  const miss = attempt(root, 'read', '--ids', '9999');

  assert.equal(status.state, 'valid');
  assert.equal(status.writable, true);
  assert.equal(read.status, 0, `零记录库读取应成功：${read.stderr}`);
  assert.equal(miss.status, 0, `无命中检索应成功：${miss.stderr}`);
});

/**
 * Given：有效库里只有一个损坏的可选标签文件
 * When：查询库状态并做普通检索
 * Then：库仍是有效库，只是标签检索被停用；普通检索照常可用
 * 防回归：可选标签异常升级成整库停用
 */
test('a tags-only anomaly keeps the library valid and disables only tag search', () => {
  const root = temp();
  attempt(root, 'init');
  const body = path.join(root, 'body.txt');
  fs.writeFileSync(body, '带标签的结论 [scope=api]');
  attempt(root, 'add', '--type', 'fact', '--content-file', body);
  fs.writeFileSync(path.join(dataBase(root), 'tags.json'), '{ 坏掉的标签文件');

  const status = JSON.parse(attempt(root, 'library-status').stdout);
  const read = attempt(root, 'read');

  assert.equal(status.state, 'valid', '仅标签异常不得降级整库状态');
  assert.equal(status.tags_enabled, false);
  assert.ok(status.tags_diagnostics.length > 0, '应给出标签降级诊断');
  assert.equal(read.status, 0, `标签异常不得阻断普通检索：${read.stderr}`);
  assert.match(read.stdout, /带标签的结论/);
});

/**
 * Given：库目录只放进部分必要文件（缺 config.yaml 与 evidence.jsonl）
 * When：查询状态、读取与尝试写入
 * Then：状态是半初始化；读只给诊断、写入被拒绝；目录内容保持原样
 * 防回归：半初始化被自动补齐成有效库
 */
test('a half-initialized library is read-only and is never completed automatically', () => {
  const root = temp();
  fs.mkdirSync(library(root));
  fs.writeFileSync(memoryFile(root), '<!-- <psm-store version="1" next_id="0001" group_dimension="" /> -->\n');
  const before = snapshotTree(library(root));
  const body = path.join(root, 'body.txt');
  fs.writeFileSync(body, '半初始化下的写入');

  const status = JSON.parse(attempt(root, 'library-status').stdout);
  const read = attempt(root, 'read');
  const added = attempt(root, 'add', '--type', 'fact', '--content-file', body);

  assert.equal(status.state, 'half_initialized');
  assert.equal(status.writable, false);
  assert.notEqual(read.status, 0, '半初始化库的读取应停用并给只读诊断');
  assert.match(read.stderr, /只读诊断/);
  assert.notEqual(added.status, 0, '半初始化库的写入必须被拒绝');
  assert.match(added.stderr, /不补缺|只读诊断|拒绝写入/);
  assert.deepEqual(snapshotTree(library(root)), before, '半初始化库不得被补缺');
});

/**
 * Given：有效库的配置被改成非法布尔值
 * When：查询状态、读取与尝试写入
 * Then：整库停读停写并指出失败点「配置」；配置字节不变、不被重置
 * 防回归：配置损坏被宽松解析或被自动重置
 */
test('a corrupt configuration stops the whole library and names the failure point', () => {
  const root = temp();
  attempt(root, 'init');
  const broken = 'version: 1\nauto_load: maybe\nauto_save: true\nauto_rate: true\n';
  fs.writeFileSync(configFile(root), broken);
  const body = path.join(root, 'body.txt');
  fs.writeFileSync(body, '损坏配置下的写入');

  const status = JSON.parse(attempt(root, 'library-status').stdout);
  const read = attempt(root, 'read');
  const added = attempt(root, 'add', '--type', 'fact', '--content-file', body);

  assert.equal(status.state, 'corrupt');
  assert.equal(status.failure_point, '配置');
  assert.notEqual(read.status, 0, '损坏配置的读取应停用');
  assert.match(read.stderr, /配置/);
  assert.notEqual(added.status, 0, '损坏配置的写入必须被拒绝');
  assert.match(added.stderr, /失败点 配置|配置/);
  assert.equal(fs.readFileSync(configFile(root), 'utf8'), broken, '损坏配置不得被重置');
});

/**
 * Given：有效库的证据账本末行不完整
 * When：查询状态与读取
 * Then：整库停读停写并指出失败点「证据账本」；账本字节不变
 * 防回归：账本损坏被忽略或被截断重写
 */
test('a corrupt evidence ledger stops the whole library and names the failure point', () => {
  const root = temp();
  attempt(root, 'init');
  const broken = '{"schema_version":1';
  fs.writeFileSync(ledgerFile(root), broken);

  const status = JSON.parse(attempt(root, 'library-status').stdout);
  const read = attempt(root, 'read');

  assert.equal(status.state, 'corrupt');
  assert.equal(status.failure_point, '证据账本');
  assert.notEqual(read.status, 0, '损坏账本的读取应停用');
  assert.match(read.stderr, /账本/);
  assert.equal(fs.readFileSync(ledgerFile(root), 'utf8'), broken, '损坏账本不得被重写');
});

/**
 * Given：写命令已经通过首次状态检查并加载了基线，随后库被外部破坏
 * When：写命令进入落盘阶段
 * Then：写前复核发现库已损坏并拒绝写入，正文字节保持不变
 * 防回归：检查与落盘之间的空档让破坏库被静默覆盖
 */
test('the write-time recheck refuses the write when the library breaks after the check', async () => {
  const root = temp();
  attempt(root, 'init');
  const before = fs.readFileSync(memoryFile(root), 'utf8');
  const child = execFile(process.execPath, [cli, '--project-root', root, 'add', '--type', 'fact'],
    { env: { ...process.env, PSM_QUIET: '1' } }, () => {});
  // 写入超过管道缓冲区的内容，等写回调返回：此时子进程已读完 stdin（基线已加载），
  // 外部破坏必然落在「检查通过之后、落盘之前」的窗口里。
  await new Promise((resolve, reject) => {
    child.stdin.write(Buffer.alloc(1024 * 1024, 'x'), (error) => (error ? reject(error) : resolve()));
  });
  fs.writeFileSync(configFile(root), 'version: 1\nauto_load: maybe\nauto_save: true\nauto_rate: true\n');
  child.stdin.end();

  const exit = await new Promise((resolve) => {
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code) => resolve({ code, stderr }));
  });

  assert.notEqual(exit.code, 0, '库被破坏后的写入必须被拒绝');
  assert.match(exit.stderr, /拒绝写入|配置/);
  assert.equal(fs.readFileSync(memoryFile(root), 'utf8'), before, '被拒绝的写入不得改动正文');
});

/**
 * Given：库目录里核心文件齐全，但多出一个来源不明的文件
 * When：查询状态、读取与尝试写入
 * Then：状态是半初始化；报告来源不明的条目；维护操作停止，目录内容保持原样
 * 防回归：来源不明的内容被当成有效库继续读写
 */
test('a library with unknown entries is read-only and names them', () => {
  const root = temp();
  attempt(root, 'init');
  const stray = path.join(dataBase(root), 'notes.txt');
  fs.writeFileSync(stray, '来源不明的残留文件');
  const before = snapshotTree(dataBase(root));
  const body = path.join(root, 'body.txt');
  fs.writeFileSync(body, '来源不明时的写入');

  const status = JSON.parse(attempt(root, 'library-status').stdout);
  const read = attempt(root, 'read');
  const added = attempt(root, 'add', '--type', 'fact', '--content-file', body);

  assert.equal(status.state, 'half_initialized');
  assert.deepEqual(status.unknown_entries, ['notes.txt']);
  assert.notEqual(read.status, 0, '来源不明时的读取应停用并给只读诊断');
  assert.match(read.stderr, /只读诊断/);
  assert.notEqual(added.status, 0, '来源不明时的写入必须被拒绝');
  assert.deepEqual(snapshotTree(dataBase(root)), before, '来源不明时不得改动库目录');
});

/**
 * Given：接入中断后库目录里只有凭据文件 setup-resume.json（半初始化的一种）
 * When：查询库状态并尝试写入
 * Then：状态仍是半初始化（缺核心文件），但凭据文件不再列为「来源不明」；
 *       写入保持被拒，目录原样——凭据供 /psm --setup 恢复判定，不是内容
 * 防回归：接入凭据把库误判为「含来源不明内容」，导致恢复流程无法只凭缺文件补缺
 */
test('setup-resume credential is known, not unknown-entry', () => {
  const root = temp();
  fs.mkdirSync(library(root), { recursive: true });
  fs.writeFileSync(path.join(library(root), 'setup-resume.json'),
    JSON.stringify({ version: 1, stage: 'awaiting-library', targets: [], expected: {} }));
  const before = snapshotTree(library(root));
  const body = path.join(root, 'body.txt');
  fs.writeFileSync(body, '凭据半初始化时的写入');

  const status = JSON.parse(attempt(root, 'library-status').stdout);
  const added = attempt(root, 'add', '--type', 'fact', '--content-file', body);

  assert.equal(status.state, 'half_initialized', '缺核心文件仍是半初始化');
  assert.deepEqual(status.unknown_entries, [], '凭据不列为来源不明条目');
  assert.deepEqual(status.missing_files, ['config.yaml', 'memory.md', 'evidence.jsonl']);
  assert.notEqual(added.status, 0, '凭据不构成写入授权，写入仍被拒绝');
  assert.deepEqual(snapshotTree(library(root)), before, '库目录保持原样');
});

/**
 * Given：缺库且普通读已经提示过接入方法
 * When：显式执行 init
 * Then：显式接入照常可用，库建成有效库
 * 防回归：门禁把显式接入路径也一起堵死
 */
test('explicit init still onboards a missing library', () => {
  const root = temp();
  attempt(root, 'read');

  const result = attempt(root, 'init');
  const status = JSON.parse(attempt(root, 'library-status').stdout);

  assert.equal(result.status, 0, `显式接入应成功：${result.stderr}`);
  assert.match(result.stdout, /PSM_INITIALIZED/);
  assert.equal(status.state, 'valid');
  assert.equal(status.writable, true);
});

/**
 * Given：没有记忆库的项目根
 * When：宿主 MemorySession 开始一个任务
 * Then：每个任务只提示一次「未使用项目记忆 + 接入方法」；上下文为空；项目目录没有被创建任何文件
 * 防回归：宿主把普通任务变成隐式建库，或反复提示同一条缺失信息
 */
test('the host session on a missing library reports one notice and creates nothing', async () => {
  const root = temp();
  const before = snapshotTree(root);
  const audit = [];
  const session = new MemorySession({ projectRoot: root, agent: null, audit: { emit: (event) => audit.push(event) } });

  const payload = await session.beginTask({ task_id: 'guard-task', query: '普通任务' });

  const notices = audit.filter((event) => event.action === 'library');
  assert.equal(notices.length, 1, '每次任务只应提示一次库缺失');
  assert.match(notices[0].notice, /未使用项目记忆/);
  assert.match(notices[0].next_step, /接入/);
  assert.deepEqual(payload.memory, []);
  assert.equal(payload.policy.auto_load, false);
  assert.equal(payload.policy.auto_save, false);
  assert.equal(payload.policy.auto_rate, false);
  assert.equal(payload.library.state, 'missing');
  assert.deepEqual(snapshotTree(root), before, '宿主不得为普通任务创建任何文件');
});
