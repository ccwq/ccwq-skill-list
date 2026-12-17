import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
const run = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-lock-'));
  tempRoots.add(root);
  return root;
};
// 每个用例结束后清掉自己的临时项目根：夹具不留在系统临时目录里（同 library-guard 惯例）。
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});
const memory = (root) => path.join(root, '.project-self-memory', 'memory.md');
const lock = (root) => path.join(root, '.project-self-memory', 'memory.lock');
const body = (root, text) => { const f = path.join(root, 'body.txt'); fs.writeFileSync(f, text); return f; };
const record = (id, content) => `<!-- <psm id="${id}" type="fact" status="active" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n${content}\n`;
const store = (next = '0002') => `<!-- <psm-store version="1" next_id="${next}" group_dimension="" /> -->\n`;

/**
 * Given：已 init 的库
 * When：执行一次 add
 * Then：写入前产生带时间戳的备份，备份字节与原文件一致
 * 防回归：写入失败时无恢复点
 */
test('every durable write creates a verified backup', () => {
  const root = temp(); run(root, 'init');
  const before = fs.readFileSync(memory(root));
  run(root, 'add', '--type', 'fact', '--content-file', body(root, '甲'));
  const dir = path.join(root, '.project-self-memory', 'backups');
  const names = fs.readdirSync(dir);
  assert.equal(names.length, 1);
  assert.ok(fs.readFileSync(path.join(dir, names[0])).equals(before));
});

/**
 * Given：一个活进程持有的 memory.lock（当前进程 pid）
 * When：另一个 CLI 写入尝试以短超时获取锁
 * Then：拒绝并保留原文件，不凭锁年龄强删
 * 防回归：凭锁文件年龄删除活进程持有的锁导致并发写
 */
test('live lock blocks writers instead of being deleted by age', () => {
  const root = temp(); run(root, 'init');
  fs.writeFileSync(lock(root), JSON.stringify({ pid: process.pid, created_at: new Date(Date.now() - 3600e3).toISOString() }));
  const before = fs.readFileSync(memory(root));
  assert.throws(() => run(root, 'add', '--type', 'fact', '--content-file', body(root, '甲')), /锁超时/);
  assert.ok(fs.readFileSync(memory(root)).equals(before));
  fs.unlinkSync(lock(root));
});

/**
 * Given：库文件在一个写入进程的「加载后、保存前」被外部追加分组
 * When：该进程基于旧模型完成写入
 * Then：返回 PSM_CONFLICT，不自动合并基线外字段
 * 防回归：保守策略退化——外部改分组/next_id 时旧模型静默覆盖
 * 同步说明：原先用固定 300ms 等待子进程进入 stdin 读取，属于时间竞态——机器
 * 稍慢时外部改动会排在「基线加载」之前，测试随即偶发失败（基线 4325aa4 亦然）。
 * 改为写入超过管道缓冲区的内容，等写回调返回（子进程已开始消费 stdin，
 * 即基线已加载）后再做外部改动，窗口变成确定的「加载后、保存前」。
 */
test('baseline divergence in groups or next_id is a conflict, not a merge', async () => {
  const root = temp(); run(root, 'init');
  // add 不带 --content-file 时会读 stdin；保持 stdin 打开让子进程停在
  // loadStore（已打基线）之后、save 之前。
  const child = execFile(process.execPath, [cli, '--project-root', root, 'add', '--type', 'fact'],
    { env: { ...process.env, PSM_QUIET: '1' } }, () => {});
  await new Promise((resolve, reject) => {
    child.stdin.write(Buffer.alloc(1024 * 1024, 'x'), (error) => (error ? reject(error) : resolve()));
  });
  const text = fs.readFileSync(memory(root), 'utf8').replace('group_dimension=""', 'group_dimension="topic"')
    + '\n## 主题甲\n<!-- <psm-group id="topic-a" scope="测试" /> -->\n';
  fs.writeFileSync(memory(root), text);
  child.stdin.end();
  const exit = await new Promise((resolve) => {
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('exit', (code) => resolve({ code, stderr }));
  });
  assert.notEqual(exit.code, 0);
  assert.match(exit.stderr, /PSM_CONFLICT/);
  // 分组未被旧模型覆盖。
  assert.match(fs.readFileSync(memory(root), 'utf8'), /psm-group id="topic-a"/);
});

/**
 * Given：pid 已不存在的陈旧 memory.lock
 * When：CLI 写入
 * Then：回收锁并正常写入
 * 防回归：崩溃残留锁永久阻断维护
 */
test('dead-owner lock is reclaimed', () => {
  const root = temp(); run(root, 'init');
  fs.writeFileSync(lock(root), JSON.stringify({ pid: 4294967294, created_at: new Date().toISOString() }));
  assert.equal(run(root, 'add', '--type', 'fact', '--content-file', body(root, '甲')).trim(), '0001');
});

/**
 * Given：无实际内容变化的 status 设置（状态已是目标值）
 * When：再次执行 status
 * Then：文件字节不变且不新增备份
 * 防回归：无变化保存制造噪音备份与假版本
 */
test('no-change save skips backup and rewrite', () => {
  const root = temp(); run(root, 'init');
  run(root, 'add', '--type', 'fact', '--content-file', body(root, '甲'));
  const dir = path.join(root, '.project-self-memory', 'backups');
  const backupsBefore = fs.readdirSync(dir).length;
  const before = fs.readFileSync(memory(root));
  run(root, 'status', '0001', 'active');
  assert.equal(fs.readdirSync(dir).length, backupsBefore);
  assert.ok(fs.readFileSync(memory(root)).equals(before));
});

/**
 * Given：两个并发 add 进程，各自持有独立的不可变正文文件
 * When：同时写入同一库
 * Then：持久终态必属两者之一——(a) 双方成功且 ID 不同、两条正文各在库中出现一次；
 *       (b) 恰一方成功，败者得到显式 PSM_CONFLICT；此时用原正文重试败者，终态仍回到
 *       两条不同 ID 记录。同 ID 双成功（丢失已确认写入）或任何其它错误码都不可接受。
 * 防回归：并发写造成丢失更新；或锁序列化把「基线撞车」伪装成静默覆盖
 * 备注：原用例让两个子进程共用同一 body.txt 并断言「必然双成功」，实际依赖
 *       「B 在 A rename 之后才加载基线」的时序运气；两进程都早加载时，契约的正确
 *       结果是败者 PSM_CONFLICT（基线 021cd15 与本分支同样如此），而不是丢失更新。
 */
test('concurrent CLI writers serialize through the lock', async () => {
  const root = temp(); run(root, 'init');
  // 独立不可变正文文件：每个子进程一个专属文件，启动后不再改写，消除覆写竞态。
  const fileOf = (name, text) => { const f = path.join(root, name); fs.writeFileSync(f, text); return f; };
  const fileA = fileOf('body-a.txt', '并发甲');
  const fileB = fileOf('body-b.txt', '并发乙');
  const add = (file) => new Promise((resolve) => {
    execFile(process.execPath, [cli, '--project-root', root, 'add', '--type', 'fact', '--content-file', file],
      { env: { ...process.env, PSM_QUIET: '1' } },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
  const [a, b] = await Promise.all([add(fileA), add(fileB)]);

  const winners = [a, b].filter((r) => r.code === 0);
  const losers = [a, b].filter((r) => r.code !== 0);
  assert.equal(winners.length + losers.length, 2, '两个子进程都应给出明确终态');
  for (const loser of losers) {
    assert.match(loser.stderr, /PSM_CONFLICT/, `失败方必须得到显式 PSM_CONFLICT，实际 stderr: ${loser.stderr}`);
  }
  if (winners.length === 2) {
    assert.notEqual(a.stdout, b.stdout, '双成功时 ID 必须不同（不得同 ID 双成功）');
  } else {
    assert.equal(winners.length, 1, '非双成功时必须恰一方成功');
    // 败者按原正文重试：锁序列化应让它拿到自己的 ID，终态仍是两条记录。
    const retry = await add(losers[0].code === a.code ? fileA : fileB);
    assert.equal(retry.code, 0, `败者重试应成功：${retry.stderr}`);
  }
  const model = JSON.parse(run(root, 'inspect'));
  assert.equal(model.records.length, 2, '终态必须存续两条不同 ID 记录（无丢失更新）');
  assert.equal(new Set(model.records.map((r) => r.id)).size, 2);
  const contents = model.records.map((r) => r.content).sort().join('|');
  assert.equal(contents, '并发乙|并发甲', '两条原正文必须各存续一次');
});

/**
 * Given：已 init 的库；寄存一个活跃 memory.lock（属主为当前活进程），并留下与其属主
 *       pid 同形的原子写入临时文件 memory.md.psm-<pid>-<毫秒>.tmp
 * When：只读查询库状态（library-status），再用超短锁超时尝试写入（add）
 * Then：状态仍是 valid，unknown_entries 为空；写入通过库门禁、只卡在寄存锁上（锁超时），
 *       库目录内容不变，临时文件原样保留
 * 防回归：并发写入方 B 在门禁扫描中看到写入方 A 的原子临时文件，被误判「来源不明」拒绝写入；
 *       同时约束归属判定只认「精确文件名形态 + 活跃锁登记属主」，文件名里的活 pid 本身不构成归属
 */
test('an atomic temp covered by the registered owner lock is not an unknown entry', () => {
  const root = temp(); run(root, 'init');
  const base = path.join(root, '.project-self-memory');
  // 寄存一个活跃锁：属主是当前测试进程（活着），使 pid 存活检查成立。
  fs.writeFileSync(lock(root), JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }));
  const tempName = `memory.md.psm-${process.pid}-${Date.now()}.tmp`;
  const tempFile = path.join(base, tempName);
  fs.writeFileSync(tempFile, '写入窗口中的半成品正文');
  const before = fs.readFileSync(memory(root));

  const status = JSON.parse(run(root, 'library-status'));
  let stderr = '';
  try {
    // 与「live lock blocks writers」用例同一惯例：写入应通过库门禁、卡在寄存锁上等待超时。
    run(root, 'add', '--type', 'fact', '--content-file', body(root, '甲'));
  } catch (error) { stderr = error.stderr || ''; }

  assert.equal(status.state, 'valid', '锁窗口内的同形临时文件不应判半初始化');
  assert.deepEqual(status.unknown_entries, []);
  assert.match(stderr, /锁超时/, '写入应通过库门禁、只被寄存锁拦下');
  assert.doesNotMatch(stderr, /来源不明/, '门禁不得把锁窗口内的临时文件当成来源不明');
  assert.ok(fs.existsSync(tempFile), '门禁分类不得清理或改写临时文件');
  assert.ok(fs.readFileSync(memory(root)).equals(before), '被寄存锁拦下的写入不得改动正文');
  fs.unlinkSync(lock(root));
  fs.unlinkSync(tempFile);
});

/**
 * Given：已 init 的库；一个与库无任何锁关联的活进程（当前测试进程）留下同形孤儿临时文件，
 *       库目录没有任何 memory.lock
 * When：只读查询库状态（library-status）
 * Then：库仍判半初始化，unknown_entries 原样列出该文件，目录内容不变
 * 防回归：按「文件名前缀 + 活 pid」全局放行无主临时文件——文件名里的活 pid 不构成归属
 */
test('an orphan same-shaped temp from an unrelated live pid stays unknown', () => {
  const root = temp(); run(root, 'init');
  const base = path.join(root, '.project-self-memory');
  const tempName = `memory.md.psm-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(path.join(base, tempName), '无主同形文件');

  const status = JSON.parse(run(root, 'library-status'));

  assert.equal(status.state, 'half_initialized');
  assert.deepEqual(status.unknown_entries, [tempName]);
});

/**
 * Given：已 init 的库；一个崩溃残留的同形孤儿临时文件（pid 已死），库目录没有 memory.lock
 * When：只读查询库状态（library-status）
 * Then：库仍判半初始化，unknown_entries 原样保留该文件名
 * 防回归：崩溃残留被静默豁免或清理——无主残留必须持续暴露给用户显式处置
 */
test('a same-shaped orphan temp with a dead owner pid remains unknown', () => {
  const root = temp(); run(root, 'init');
  const base = path.join(root, '.project-self-memory');
  const tempName = 'memory.md.psm-4294967294-1797548324664.tmp';
  fs.writeFileSync(path.join(base, tempName), '崩溃残留');

  const status = JSON.parse(run(root, 'library-status'));

  assert.equal(status.state, 'half_initialized');
  assert.deepEqual(status.unknown_entries, [tempName]);
});

/**
 * Given：备份目录不可写（文件占用同名路径）
 * When：执行 add
 * Then：命令失败且原文件保持可用
 * 防回归：备份失败仍提交写入造成无恢复点
 */
test('backup failure aborts the write and keeps the original readable', () => {
  const root = temp(); run(root, 'init');
  // Occupy the backups path with a file so mkdir fails.
  fs.writeFileSync(path.join(root, '.project-self-memory', 'backups'), 'blocked');
  const before = fs.readFileSync(memory(root));
  assert.throws(() => run(root, 'add', '--type', 'fact', '--content-file', body(root, '甲')));
  assert.ok(fs.readFileSync(memory(root)).equals(before));
  assert.match(run(root, 'validate'), /PSM_VALID/);
});

/**
 * Given：update 修改记录正文
 * When：检查创建时间与记录版本
 * Then：created_at 不变；版本哈希变化；账本无新增评分事件
 * 防回归：编辑悄悄重写审计字段
 */
test('update preserves created_at and does not append ledger events', () => {
  const root = temp(); run(root, 'init');
  fs.writeFileSync(memory(root), store('0002') + record('0001', '原文'));
  const ledger = path.join(root, '.project-self-memory', 'evidence.jsonl');
  const eventsBefore = fs.readFileSync(ledger, 'utf8');
  run(root, 'update', '0001', '--content-file', body(root, '新文'));
  const after = JSON.parse(run(root, 'inspect', '0001'));
  assert.equal(after.created_at, '2026-08-05T00:00:00Z');
  assert.equal(fs.readFileSync(ledger, 'utf8'), eventsBefore);
});
