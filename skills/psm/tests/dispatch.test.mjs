import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseInvocation } from '../scripts/dispatch.mjs';

/**
 * Given：`/psm` 调用没有任何参数（空字符串）
 * When：解析这次调用的参数前缀
 * Then：分流为帮助，不携带任务、维护或接入语义
 * 防回归：空白输入被当成空正文任务执行，或被当成维护/接入
 */
test('blank invocation dispatches to help', () => {
  const result = parseInvocation('');

  assert.equal(result.kind, 'help');
});

/**
 * Given：正文里出现 `--setup` 字样（`解释 --setup`）
 * When：解析参数前缀
 * Then：整串按任务正文处理，不把正文里的开关当选项解析
 * 防回归：扫描正文中的开关，把「解释 --setup」误执行成显式接入
 */
test('a body containing --setup stays a task', () => {
  const result = parseInvocation('解释 --setup');

  assert.equal(result.kind, 'task');
  assert.equal(result.body, '解释 --setup');
});

/**
 * Given：独立 `--` 后跟以连字符开头的正文（`-- -x 报错`）
 * When：解析参数前缀
 * Then：`--` 之后全部内容作为任务正文原样保留
 * 防回归：`-x` 被当成未知开关整次拒绝，连字符开头的正文无法表达
 */
test('an explicit -- passes a dash-leading body through', () => {
  const result = parseInvocation('-- -x 报错');

  assert.equal(result.kind, 'task');
  assert.equal(result.body, '-x 报错');
});

/**
 * Given：独立 `--` 之后没有任何内容
 * When：解析参数前缀
 * Then：整次拒绝并指出缺正文，不执行任何动作
 * 防回归：空 `--` 被当成空正文任务静默执行
 */
test('a bare -- without a body is refused', () => {
  const result = parseInvocation('--');

  assert.equal(result.kind, 'refuse');
  assert.equal(result.code, 'missing-body');
});

/**
 * Given：正文以普通词开头、后面跟着开关样式的词（`检查 --no-load 是否生效`）
 * When：解析参数前缀
 * Then：从首个普通词起的原始串整体作为正文，其中 `-` 词不参与解析
 * 防回归：正文保留被截断或重新拼接，破坏原始表达
 */
test('everything after the first plain word is body, kept verbatim', () => {
  const result = parseInvocation('检查 --no-load 是否生效');

  assert.equal(result.kind, 'task');
  assert.equal(result.body, '检查 --no-load 是否生效');
});

/**
 * Given：单独的盘点开关 `-g`
 * When：解析参数前缀
 * Then：分流为维护，模式为 grilling，不带正文
 * 防回归：盘点开关被当成任务正文或帮助
 */
test('-g alone dispatches to grilling maintenance', () => {
  const result = parseInvocation('-g');

  assert.equal(result.kind, 'maintenance');
  assert.deepEqual(result.modes, ['grilling']);
});

/**
 * Given：盘点与评分组合 `-g -r`（唯一允许的维护组合）
 * When：解析参数前缀
 * Then：分流为维护，两种模式按输入顺序保留
 * 防回归：合法组合被整次拒绝
 */
test('-g -r is the only allowed maintenance combination', () => {
  const result = parseInvocation('-g -r');

  assert.equal(result.kind, 'maintenance');
  assert.deepEqual(result.modes, ['grilling', 'rate']);
});

/**
 * Given：盘点与清理组合 `-g -t`（超出允许组合范围）
 * When：解析参数前缀
 * Then：整次拒绝并指出非法组合，不执行任何维护
 * 防回归：清理被静默混入盘点
 */
test('-g -t is refused as an illegal combination', () => {
  const result = parseInvocation('-g -t');

  assert.equal(result.kind, 'refuse');
  assert.equal(result.code, 'bad-combination');
});

/**
 * Given：维护开关 `-t` 后面接了任务正文
 * When：解析参数前缀
 * Then：整次拒绝，指出维护不带正文
 * 防回归：维护开关把正文吞成自己的操作对象
 */
test('a maintenance switch with a body is refused', () => {
  const result = parseInvocation('-t 清理旧记录');

  assert.equal(result.kind, 'refuse');
  assert.equal(result.code, 'maintenance-with-body');
});

/**
 * Given：长写法 `--rate` 与短写法等价
 * When：解析参数前缀
 * Then：同样分流为维护 mode rate
 * 防回归：长短写法行为分叉
 */
test('long maintenance spelling --rate matches -r', () => {
  const result = parseInvocation('--rate');

  assert.equal(result.kind, 'maintenance');
  assert.deepEqual(result.modes, ['rate']);
});

/**
 * Given：显式接入 `--setup` 带了任务正文
 * When：解析参数前缀
 * Then：整次拒绝并提示分开调用，不执行接入、不执行任务
 * 防回归：接入顺带执行正文任务
 */
test('--setup with a body is refused entirely', () => {
  const result = parseInvocation('--setup 顺便读一下记忆');

  assert.equal(result.kind, 'refuse');
  assert.equal(result.code, 'setup-with-extra');
});

/**
 * Given：显式接入 `--setup` 混入其他开关
 * When：解析参数前缀
 * Then：整次拒绝
 * 防回归：接入与其他自动行为叠加
 */
test('--setup combined with another switch is refused', () => {
  const result = parseInvocation('--setup --no-load');

  assert.equal(result.kind, 'refuse');
  assert.equal(result.code, 'setup-with-extra');
});

/**
 * Given：旧暂存入口 `-a` 在选项位置出现
 * When：解析参数前缀
 * Then：整次报停并说明暂存已移除，不执行附带任务、不写入
 * 防回归：旧开关被静默忽略或转换成任务/写入
 */
test('the removed -a switch stops the invocation outright', () => {
  const result = parseInvocation('-a 记录结论');

  assert.equal(result.kind, 'refuse');
  assert.equal(result.code, 'removed-switch');
});

/**
 * Given：旧暂存入口长写法 `--cache-write` 在选项位置出现
 * When：解析参数前缀
 * Then：同样整次报停
 * 防回归：长写法绕过旧开关拦截
 */
test('the removed long spelling --cache-write also stops', () => {
  const result = parseInvocation('--cache-write');

  assert.equal(result.kind, 'refuse');
  assert.equal(result.code, 'removed-switch');
});

/**
 * Given：一个未定义的开关 `--bogus`
 * When：解析参数前缀
 * Then：整次拒绝并指出未知开关
 * 防回归：未知开关被当成正文吞掉
 */
test('an unknown switch is refused', () => {
  const result = parseInvocation('--bogus');

  assert.equal(result.kind, 'refuse');
  assert.equal(result.code, 'unknown-switch');
});

/**
 * Given：显式接入 `--setup` 单独使用
 * When：解析参数前缀
 * Then：分流为接入，不携带任何其他语义
 * 防回归：合法单用被误拒
 */
test('a lone --setup dispatches to setup', () => {
  const result = parseInvocation('--setup');

  assert.equal(result.kind, 'setup');
});

/**
 * Given：显式读取 `-l` 单独使用
 * When：解析参数前缀
 * Then：分流为维护 mode load
 * 防回归：显式读取与任务路径混淆
 */
test('-l alone dispatches to load maintenance', () => {
  const result = parseInvocation('-l');

  assert.equal(result.kind, 'maintenance');
  assert.deepEqual(result.modes, ['load']);
});

// ---------- 主题盘点（-c / --compile） ----------

/**
 * Given：主题盘点短名 `-c` 单独使用
 * When：解析参数前缀
 * Then：分流为独立的主题盘点模式，不带主题
 * 防回归：退役短名被继续当作旧暂存开关拒绝，主题盘点无从进入
 */
test('-c alone dispatches to the compile route', () => {
  const result = parseInvocation('-c');

  assert.equal(result.kind, 'compile');
  assert.equal(result.topic, null);
});

/**
 * Given：主题盘点长写法 `--compile` 单独使用
 * When：解析参数前缀
 * Then：与短名一致分流为主题盘点
 * 防回归：长短写法行为分叉
 */
test('the long spelling --compile matches -c', () => {
  const result = parseInvocation('--compile');

  assert.equal(result.kind, 'compile');
  assert.equal(result.topic, null);
});

/**
 * Given：主题盘点后紧跟自由文本主题（`-c 证书轮换`）
 * When：解析参数前缀
 * Then：主题原样保留为盘点范围，不被当成任务正文执行
 * 防回归：主题被吞掉或降级成普通任务
 */
test('-c with a free-text topic keeps the topic as the compile scope', () => {
  const result = parseInvocation('-c 证书轮换');

  assert.equal(result.kind, 'compile');
  assert.equal(result.topic, '证书轮换');
});

/**
 * Given：主题盘点用独立 `--` 传入以连字符开头的主题
 * When：解析参数前缀
 * Then：主题原样保留，`--` 之后不解析成开关
 * 防回归：连字符开头的主题被当作未知开关整次拒绝
 */
test('-c with -- passes a dash-leading topic through', () => {
  const result = parseInvocation('-c -- -证书 轮换');

  assert.equal(result.kind, 'compile');
  assert.equal(result.topic, '-证书 轮换');
});

/**
 * Given：主题盘点后独立 `--` 之后没有内容
 * When：解析参数前缀
 * Then：整次拒绝并指出缺正文
 * 防回归：空主题被当成「全库盘点」静默执行
 */
test('-c with an empty -- body is refused', () => {
  const result = parseInvocation('-c --');

  assert.equal(result.kind, 'refuse');
  assert.equal(result.code, 'missing-body');
});

/**
 * Given：主题盘点与其它维护开关同现（`-c -g`）
 * When：解析参数前缀
 * Then：整次拒绝，主题盘点须单用
 * 防回归：盘点顺带触发策展或评分
 */
test('-c combined with another switch is refused', () => {
  for (const raw of ['-c -g', '-c -r', '-c -t', '-c -l', '-c --no-load', '-c --setup']) {
    const result = parseInvocation(raw);

    assert.equal(result.kind, 'refuse', raw);
    assert.equal(result.code, 'compile-with-extra', raw);
  }
});

/**
 * Given：旧暂存入口长写法 `--cache-write` 与新短名并存
 * When：分别解析
 * Then：长写法仍整次报停，短名只走主题盘点
 * 防回归：退役的长写法被短名复用顺带放行
 */
test('-c reuse does not revive the removed --cache-write long spelling', () => {
  assert.equal(parseInvocation('--cache-write').code, 'removed-switch');
  assert.equal(parseInvocation('-c').kind, 'compile');
});



// ---------- 文档一致性（工单 04 验收第 5 条） ----------

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Given：SKILL.md 的 frontmatter argument-hint
 * When：逐槽位与已实现的前缀解析行为对照
 * Then：提示中每个开关都被解析器认识，且不含已停用的 -a
 * 防回归：参数提示引入解析器不认识或已停用的开关
 */
test('the frontmatter argument hint lists only switches the parser knows', () => {
  const frontmatter = fs.readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8')
    .match(/^---\r?\n([\s\S]*?)\r?\n---/)[1];
  const hint = frontmatter.match(/^argument-hint:\s*"(.*)"$/m)[1];

  const slots = hint.split(/\s+/);
  const knownSwitches = ['setup', 'grilling', 'rate', 'trim', 'load', 'compile', 'no-load', 'no-save', 'no-rate',
    'no-load-session', 'no-save-session', 'no-rate-session'];
  let switchCount = 0;
  for (const slot of slots) {
    const name = slot.replace(/^[[]?|\]$/g, '').match(/^-{1,2}[a-z-]+/)?.[0];
    if (!name) continue;
    switchCount++;
    const long = { '-g': 'grilling', '-r': 'rate', '-t': 'trim', '-l': 'load', '-c': 'compile' }[name] ?? name.replace(/^--/, '');
    assert.ok(knownSwitches.includes(long), `argument-hint 含未定义槽位 ${name}`);
    assert.ok(!['a'].includes(long), `argument-hint 含已停用开关 -${long}`);
  }
  assert.ok(switchCount >= 11, `argument-hint 应至少列出 11 个开关，实际 ${switchCount}`);
});

// Given：旧版本的 PSM 安装开关。
// When：用户单用或在任务前传入该开关。
// Then：拒绝整个调用，不把旧开关作为任务执行。
test('rejects the retired project MCP setup switch', () => {
  for (const raw of ['--install-mcp', '--install-mcp task', '--setup --install-mcp']) {
    assert.equal(parseInvocation(raw).code, 'unknown-switch');
  }
});
