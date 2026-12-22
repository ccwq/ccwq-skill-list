// CLI recall（召回迁移工单）——`recall --json -- <query>` 只读命令的行为测试。
// 契约：纯 JSON stdout；candidates 至多 3 个 Wiki 候选（label+link，无正文）；
// 正文读取是同命令第二次调用（--wiki-page <link>），每次重跑同一 selection 并
// 校验成员资格；固定根/realpath 边界/库状态门禁/排名全部复用既有实现。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 选址感知夹具（工单 14）：库文件与固定 Wiki 根跟随统一选址。
import { dataBase, dataMemory, dataConfig, wikiBase } from './helpers/data-base.mjs';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-cli-recall-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});
const memory = (root) => dataMemory(root);
const config = (root) => dataConfig(root);

const run = (root, ...argv) => execFileSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
// 旧 JSON 契约（工单 07 迁移）：默认输出已改为纯文本，旧 JSON 范围与形态
// 统一迁移到显式 `--json` 档；助手在命令名后注入 `--json`（选项须在 `--` 前）。
const json = (root, command, ...argv) => JSON.parse(run(root, command, '--json', ...argv));
const fail = (root, ...argv) => {
  const result = spawnSync(process.execPath, [cli, '--project-root', root, ...argv], { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
  assert.equal(result.status, 1, `应退出 1：${result.stdout}${result.stderr}`);
  return String(result.stderr || result.stdout);
};

const store = (next = '0001') => `<!-- <psm-store version="1" next_id="${next}" group_dimension="" /> -->\n`;
const record = (id, content) => `<!-- <psm id="${id}" type="fact" status="active" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n${content}\n`;

function init(root, values = {}) {
  run(root, 'init', '--no-gitignore');
  const lines = fs.readFileSync(config(root), 'utf8').split(/\r?\n/);
  for (const [key, value] of Object.entries(values)) {
    const index = lines.findIndex((line) => new RegExp(`^${key}:`).test(line));
    if (index >= 0) lines[index] = `${key}: ${value}`;
    else lines.push(`${key}: ${value}`);
  }
  fs.writeFileSync(config(root), lines.join('\n'));
}

/** 有效库 + 一条相关短记忆 + 固定根 Wiki（索引 + 两页）。 */
function wikiFixture(root) {
  init(root, { auto_load: 'true' });
  fs.writeFileSync(memory(root), store('0002') + record('0001', 'RECALL_SENTINEL_A 部署前先跑 smoke test'));
  const wiki = wikiBase(root);
  fs.mkdirSync(wiki, { recursive: true });
  fs.writeFileSync(path.join(wiki, 'index.md'),
    '# 项目 Wiki 索引\n\n- [部署 runbook](deploy-runbook.md) — 发布前检查单\n- [回滚步骤](rollback.md) — 紧急恢复\n');
  fs.writeFileSync(path.join(wiki, 'deploy-runbook.md'), '# 部署 runbook\n\n1. 停流量\n2. 交换产物\n');
  fs.writeFileSync(path.join(wiki, 'rollback.md'), '# 回滚步骤\n\n1. 恢复备份\n');
}

/**
 * Given：有效库，任务正文经 `--` 哨兵安全传入（正文含连字符样词）
 * When：`recall --json -- <query>` 执行只读召回
 * Then：stdout 为纯 JSON（无 PSM_ 前缀行）；memoryContext 含相关短记忆；
 *       selectionAudit 如实交付；零命中时 wiki.candidates 至多 3 条且不含正文
 * 防回归：flag 样正文被当选项解析，或召回把页正文塞进主输出
 */
test('recall returns pure JSON with memoryContext and bounded wiki candidates', () => {
  const root = temp();
  wikiFixture(root);
  // 正文以 `-g --setup` 开头：不经 `--` 会被当开关；经 `--` 恒为正文。
  const out = run(root, 'recall', '--json', '--', '-g --setup 部署前 smoke');
  assert.doesNotMatch(out, /^PSM_/m, 'stdout 只能是纯 JSON');
  const payload = JSON.parse(out);
  assert.match(payload.memoryContext, /RECALL_SENTINEL_A/);
  assert.ok(payload.selectionAudit.mode === 'relevant');
  assert.equal(payload.library.state, 'valid');
  // 相关短记忆命中：短判断够用，零命中回退不触发。
  assert.deepEqual(payload.wiki.candidates, []);
  assert.equal(payload.wiki.need, 'short');
});

/**
 * Given：有效库但查询与短记忆零相关（零命中）
 * When：`recall --json -- <query>` 完成相关召回
 * Then：wiki.candidates 至多 3 条，每条只有 label 与 link，无正文与真实路径；
 *       命中按分词相关性排序
 * 防回归：零命中回退交付索引或页面正文，或不设上限
 */
test('zero-hit fallback lists at most three wiki candidates without bodies', () => {
  const root = temp();
  wikiFixture(root);
  const payload = json(root, 'recall', '--', '发布检查单');
  assert.equal(payload.memoryContext, '');
  assert.ok(payload.wiki.candidates.length > 0 && payload.wiki.candidates.length <= 3, '候选数量 1..3');
  assert.ok(payload.wiki.candidates.length <= 3);
  for (const item of payload.wiki.candidates) {
    assert.ok(item.label && typeof item.label === 'string');
    assert.ok(item.link && typeof item.link === 'string');
    assert.ok(!('content' in item), '候选不携带正文');
    assert.ok(!('realTarget' in item), '候选不携带真实路径');
  }
  assert.equal(payload.wiki.candidates[0].link, 'deploy-runbook.md', '相关候选居首');
});

/**
 * Given：第一次 recall 返回 Wiki 候选
 * When：同 query 再次调用 recall 并带 `--wiki-page <link>` 读页
 * Then：CLI 重跑同一 selection 校验成员资格；命中返回该页正文；
 *       executionAuthorized 恒 false（历史步骤不授权执行）
 * 防回归：--wiki-page 读取跳过 selection 重算（TOCTOU），或交付执行授权
 */
test('wiki-page re-runs the same selection and validates membership before reading', () => {
  const root = temp();
  wikiFixture(root);
  const query = '发布检查单';
  const first = json(root, 'recall', '--', query);
  const link = first.wiki.candidates[0].link;
  const page = json(root, 'recall', '--wiki-page', link, '--', query);
  assert.equal(page.status, 'read');
  assert.equal(page.path, link);
  assert.match(page.content, /部署 runbook/);
  assert.equal(page.executionAuthorized, false);
});

/**
 * Given：候选曾入选，但索引被并发修改后 selection 变化（该页不再入选）
 * When：仍用旧的 `--wiki-page <link>` 请求
 * Then：返回 stale-candidate（非零退出 + PSM_ERROR），不交付正文
 * 防回归：过期候选绕过成员资格校验读到页正文
 */
test('stale candidate is refused without page content', () => {
  const root = temp();
  wikiFixture(root);
  const query = '发布检查单';
  const first = json(root, 'recall', '--', query);
  const link = first.wiki.candidates[0].link;
  // 并发改写索引：清除所有匹配行，selection 变化后该页不再入选。
  const wiki = wikiBase(root);
  fs.writeFileSync(path.join(wiki, 'index.md'), '# 项目 Wiki 索引\n\n- [无关页](unrelated.md)\n');
  const message = fail(root, 'recall', '--json', '--wiki-page', link, '--', query);
  assert.match(message, /stale-candidate|候选/);
});

/**
 * Given：`--wiki-page` 给出的链接不在本轮候选内
 * When：请求读取
 * Then：拒绝（stale-candidate），不按路径越权直读固定根内页
 * 防回归：--wiki-page 变成任意路径读取入口
 */
test('wiki-page rejects links outside the current candidate set', () => {
  const root = temp();
  wikiFixture(root);
  const query = '发布检查单';
  json(root, 'recall', '--', query);
  const message = fail(root, 'recall', '--json', '--wiki-page', 'rollback.md', '--', query);
  assert.match(message, /stale-candidate|候选/);
});

/**
 * Given：`--wiki-need procedure` 且短记忆带末尾直达链接
 * When：`recall --json --wiki-need procedure -- <query>`
 * Then：走 procedure 路径：候选来自该直达链接（selection 同一函数，无第二套语义）；
 *       直达链接的 link 保持 memory.md 相对形态（可含 wiki/ 前缀）
 * 防回归：CLI 自造候选规则偏离 buildWikiRecall 既有 need 语义
 */
test('procedure need uses the existing direct-link route for candidates', () => {
  const root = temp();
  init(root, { auto_load: 'true' });
  fs.writeFileSync(memory(root), store('0002')
    + record('0001', 'SSH 排查见 [SSH 排查步骤](wiki/runbook-ssh.md)。'));
  const wiki = wikiBase(root);
  fs.mkdirSync(wiki, { recursive: true });
  fs.writeFileSync(path.join(wiki, 'runbook-ssh.md'), '# SSH 排查\n\n1. ssh -v\n');
  fs.writeFileSync(path.join(wiki, 'index.md'), '# 索引\n- [SSH 排查步骤](runbook-ssh.md)\n');

  const payload = json(root, 'recall', '--wiki-need', 'procedure', '--', 'SSH 连不上');
  assert.match(payload.memoryContext, /SSH/);
  assert.equal(payload.wiki.need, 'procedure');
  const links = payload.wiki.candidates.map((item) => item.link);
  assert.ok(links.includes('wiki/runbook-ssh.md'), `直达链接应入选（memory.md 相对形态）：${JSON.stringify(links)}`);
  // 同一候选可经 --wiki-page 直读（成员资格按 link 原样匹配，不重复加前缀）。
  const page = json(root, 'recall', '--wiki-need', 'procedure', '--wiki-page', 'wiki/runbook-ssh.md', '--', 'SSH 连不上');
  assert.equal(page.status, 'read');
  assert.match(page.content, /ssh -v/);
});

/**
 * Given：短判断直达链接指向固定根外的词法路径（不带 wiki/ 前缀）
 * When：`--wiki-need procedure` 查询
 * Then：resolveWikiLink 的固定根边界在候选阶段即生效，该链接不入选候选
 * 防回归：CLI 候选折算时把固定根外词法路径也列进候选
 */
test('direct link outside the fixed root is never a candidate', () => {
  const root = temp();
  init(root, { auto_load: 'true' });
  fs.writeFileSync(memory(root), store('0002')
    + record('0001', 'SSH 排查见 [SSH 排查步骤](runbook-ssh.md)。'));
  const wiki = wikiBase(root);
  fs.mkdirSync(wiki, { recursive: true });
  fs.writeFileSync(path.join(wiki, 'runbook-ssh.md'), '# SSH 排查\n\n1. ssh -v\n');

  const payload = json(root, 'recall', '--wiki-need', 'procedure', '--', 'SSH 连不上');
  assert.deepEqual(payload.wiki.candidates, [], '固定根外词法链接不得成为候选');
});

/**
 * Given：`--no-load` 任务
 * When：`recall --json --no-load -- <query>`
 * Then：跳过库探测与自动召回：memoryContext 为空、wiki.skipped 为 true、
 *       无候选交付；缺库不建库（无 init 副作用）
 * 防回归：recall 顺带建库或对 --no-load 仍做 Wiki 工作
 */
test('no-load skips recall work and never initialises a library', () => {
  const root = temp();
  const payload = json(root, 'recall', '--no-load', '--', '任意任务');
  assert.equal(payload.memoryContext, '');
  assert.equal(payload.wiki.skipped, true);
  assert.deepEqual(payload.wiki.candidates, []);
  assert.equal(payload.library, null);
  assert.equal(fs.existsSync(path.join(root, '.psm')), false, '不得顺带建库');
  assert.equal(fs.existsSync(path.join(root, '.project-self-memory')), false);
});

/**
 * Given：缺库项目（目录不存在）
 * When：`recall --json -- <query>`
 * Then：如实报告 library state missing，memoryContext 空，不建任何文件
 * 防回归：recall 把检查变成 init
 */
test('recall on a missing library reports missing without side effects', () => {
  const root = temp();
  const payload = json(root, 'recall', '--', '查询');
  assert.equal(payload.library.state, 'missing');
  assert.equal(payload.memoryContext, '');
  assert.deepEqual(payload.wiki.candidates, []);
  assert.equal(fs.readdirSync(root).length, 0, '零文件写入');
});

/**
 * Given：固定根存在且索引可匹配，但库核心损坏（memory.md 不可解析）
 * When：`recall --json -- <query>`
 * Then：按库状态停用短记忆召回（fail-closed 语义如实报告），不猜内容
 * 防回归：损坏库被当作空库照常召回
 */
test('recall fails closed on a corrupt store', () => {
  const root = temp();
  init(root, { auto_load: 'true' });
  fs.writeFileSync(memory(root), 'not a store at all\n');
  const payload = json(root, 'recall', '--', '部署');
  assert.equal(payload.library.state, 'corrupt');
  assert.equal(payload.memoryContext, '');
});

/**
 * Given：Wiki 页被符号链接引出固定根外
 * When：该页词法上在固定根内、被索引排名命中后尝试成为候选
 * Then：resolveWikiLink 的双重 realpath 边界在候选阶段即生效——越界页不入选，
 *       候选为空或仅剩根内页；读取越界页只能得到 stale-candidate 拒绝
 * 防回归：--wiki-page 或候选折算绕过固定根物理边界
 */
test('wiki-page honours the physical fixed-root boundary', () => {
  const root = temp();
  wikiFixture(root);
  const outside = temp();
  fs.writeFileSync(path.join(outside, 'escape.md'), '# 项目外页面\n');
  const wiki = wikiBase(root);
  fs.symlinkSync(path.join(outside, 'escape.md'), path.join(wiki, 'escape.md'));
  fs.writeFileSync(path.join(wiki, 'index.md'),
    '# 索引\n\n- [逃逸页](escape.md) — 逃逸\n- [部署 runbook](deploy-runbook.md) — 发布\n');
  const query = '逃逸';
  const first = json(root, 'recall', '--', query);
  assert.ok(first.wiki.candidates.every((item) => item.link !== 'escape.md'),
    '越出固定根的链接不得成为候选');
  // 按词法 link 请求读取：成员资格（或边界解析）必须拒绝，不交付项目外内容。
  const message = fail(root, 'recall', '--json', '--wiki-page', 'escape.md', '--', query);
  assert.match(message, /stale-candidate|候选/);
});

/**
 * Given：超 64 KiB 的 Wiki 页入选候选
 * When：`--wiki-page` 读取
 * Then：拒绝交付（超限不截断），非零退出并说明大小
 * 防回归：超大页被截断后当作完整内容交付
 */
test('oversized wiki page is refused instead of truncated', () => {
  const root = temp();
  wikiFixture(root);
  const wiki = wikiBase(root);
  const big = '# 大页\n\n' + 'x'.repeat(64 * 1024 + 1);
  fs.writeFileSync(path.join(wiki, 'big.md'), big);
  fs.writeFileSync(path.join(wiki, 'index.md'), '# 索引\n\n- [大页](big.md) — big\n');
  const query = 'big';
  const first = json(root, 'recall', '--', query);
  assert.equal(first.wiki.candidates[0].link, 'big.md');
  const message = fail(root, 'recall', '--json', '--wiki-page', 'big.md', '--', query);
  assert.match(message, /64 KiB|超限|过大/);
});

/**
 * Given：重复选项或非法 --wiki-need 值
 * When：调用 recall
 * Then：用法错误退出 1，不执行任何召回
 * 防回归：静默取首个或接受任意 need 值
 */
test('invalid usage is refused before any recall work', () => {
  const root = temp();
  wikiFixture(root);
  assert.match(fail(root, 'recall', '--wiki-need', 'bogus', '--', '部署'), /wiki-need/);
  assert.match(fail(root, 'recall'), /query|正文/);
  assert.match(fail(root, 'recall', '--'), /query|正文/);
});

/**
 * Given：两次 recall 之间配置的检索门槛被调高（候选集变化）
 * When：第二次调用仍传第一次的候选
 * Then：成员资格按「本次 selection 重算」判定，如实拒绝
 * 防回归：候选成员资格跨调用缓存
 */
test('membership is recomputed per call, not cached', () => {
  const root = temp();
  wikiFixture(root);
  const query = '发布检查单';
  const first = json(root, 'recall', '--', query);
  const link = first.wiki.candidates[0].link;
  // 关闭自动加载：零命中回退前提（有效库完成 relevant 召回）不再满足。
  init(root, { auto_load: 'false' });
  const second = json(root, 'recall', '--', query);
  assert.equal(second.wiki.candidates.length, 0, '配置变化后不再出候选');
  const message = fail(root, 'recall', '--json', '--wiki-page', link, '--', query);
  assert.match(message, /stale-candidate|候选/);
});

/**
 * Given：有效库，查询与短记忆相关（零命中回退不触发）
 * When：`recall --json -- <query>` 后带 `--wiki-page` 读索引里某页
 * Then：相关命中时无候选（短判断够用），--wiki-page 同样按成员资格拒绝
 * 防回归：相关命中却仍交付候选，或允许绕过候选直读
 */
test('relevant hit yields no candidates and no page bypass', () => {
  const root = temp();
  wikiFixture(root);
  const query = 'RECALL_SENTINEL_A 部署前 smoke';
  const payload = json(root, 'recall', '--', query);
  assert.deepEqual(payload.wiki.candidates, []);
  const message = fail(root, 'recall', '--json', '--wiki-page', 'deploy-runbook.md', '--', query);
  assert.match(message, /stale-candidate|候选/);
});

/**
 * Given：核心损坏的库，固定根 Wiki 索引存在
 * When：`recall --json -- <query>`（short 模式）与 `--wiki-need procedure` 分别调用
 * Then：short 不自动搜索索引（onDemand 只在显式 procedure/major-change），
 *       candidates 为空；procedure 才给按需候选；psmUsed 均为 false
 * 防回归：invalid 库借零命中回退自动搜索 Wiki
 */
test('invalid library does not auto-search wiki on short need', () => {
  const root = temp();
  init(root, { auto_load: 'true' });
  fs.writeFileSync(memory(root), 'not a store at all\n');
  const wiki = wikiBase(root);
  fs.mkdirSync(wiki, { recursive: true });
  fs.writeFileSync(path.join(wiki, 'index.md'), '# 索引\n- [部署 runbook](deploy-runbook.md) — 发布\n');
  fs.writeFileSync(path.join(wiki, 'deploy-runbook.md'), '# 部署\n');

  const short = json(root, 'recall', '--', '发布检查单');
  assert.equal(short.library.state, 'corrupt');
  assert.deepEqual(short.wiki.candidates, [], 'short 不得自动搜索索引');
  const proc = json(root, 'recall', '--wiki-need', 'procedure', '--', '发布检查单');
  assert.equal(proc.wiki.psmUsed, false, '明确未使用 PSM 短记忆');
  assert.ok(proc.wiki.candidates.length > 0, '显式 procedure 给按需候选');
});

/**
 * Given：有效库读取 selection 之后、读页之前，库目录被整体替换（同路径换内容）
 * When：仍以第一次的候选发起 `--wiki-page` 读页
 * Then：root identity 复核发现根身份变化，按 PSM_CONFLICT 拒绝交付正文
 * 防回归：用旧 realTarget 读新现场（TOCTOU 跨调用窗口）
 */
test('page read revalidates root identity and refuses on drift', () => {
  const root = temp();
  wikiFixture(root);
  const query = '发布检查单';
  const first = json(root, 'recall', '--', query);
  const link = first.wiki.candidates[0].link;
  // 模拟跨调用漂移：候选进程序列化后再换库（同路径、不同 inode 的目录替换）。
  const base = dataBase(root);
  fs.rmSync(base, { recursive: true, force: true });
  init(root, { auto_load: 'true' });
  const message = fail(root, 'recall', '--json', '--wiki-page', link, '--', query);
  assert.match(message, /stale-candidate|候选|CONFLICT/);
});

/**
 * Given：任务正文本身包含 `--project-root` 样词
 * When：正文经 `--` 哨兵传入
 * Then：哨兵后正文恒为 query 的一部分，绝不改变项目根解析；
 *       `--expect-data-root` 不匹配时同样按冲突拒绝
 * 防回归：全局 opt 扫描把哨兵后的旗标样词当成真选项
 */
test('sentinel-protected query never parses as global options', () => {
  const root = temp();
  wikiFixture(root);
  // 哨兵后出现 --project-root 样词：query 原样保留，项目根不变。
  const payload = json(root, 'recall', '--', '检查 --project-root E:/elsewhere 部署');
  assert.match(payload.query, /--project-root/);
  assert.equal(payload.library.state, 'valid');
  // --expect-data-root 错误值：显式绑定生效，按 PSM_CONFLICT 拒绝（不静默换库）。
  const message = fail(root, 'recall', '--expect-data-root', '["bad"]', '--', '发布检查单');
  assert.match(message, /CONFLICT/);
});
test('major-change keeps index-plus-supersession semantics', () => {
  const root = temp();
  init(root, { auto_load: 'true' });
  fs.writeFileSync(memory(root), store('0002')
    + record('0001', 'SSH 排查见 [SSH 排查步骤](wiki/runbook-ssh.md)。'));
  const wiki = wikiBase(root);
  fs.mkdirSync(wiki, { recursive: true });
  fs.writeFileSync(path.join(wiki, 'runbook-ssh.md'),
    '# SSH 排查\n\n1. ssh -v\n\n> 已被 [新版排查](runbook-ssh-v2.md) 取代。\n');
  fs.writeFileSync(path.join(wiki, 'runbook-ssh-v2.md'), '# SSH 排查 v2\n');
  fs.writeFileSync(path.join(wiki, 'index.md'), '# 索引\n- [SSH 排查步骤](runbook-ssh.md)\n');

  const payload = json(root, 'recall', '--wiki-need', 'major-change', '--', 'SSH');
  assert.equal(payload.wiki.need, 'major-change');
  assert.ok(payload.wiki.index && payload.wiki.index.length >= 1, 'major-change 仍交付索引线索');
  assert.ok(payload.wiki.supersession, '取代记录线索保留');
});
