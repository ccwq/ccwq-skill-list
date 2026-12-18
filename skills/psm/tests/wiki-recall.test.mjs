import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractWikiLink, resolveWikiLink, buildWikiRecall } from '../scripts/wiki-recall.mjs';
import * as wikiRecallModule from '../scripts/wiki-recall.mjs';

// 测试隔离：临时根统一放本工单登记目录 .scratch/06-temp，用后即清。
const ticketTempRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '../../../.scratch/06-temp');
fs.mkdirSync(ticketTempRoot, { recursive: true });
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(ticketTempRoot, 'wiki-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

const memoryDir = (root) => path.join(root, '.project-self-memory');
const memoryFile = (root) => path.join(memoryDir(root), 'memory.md');

/**
 * Given：短判断末尾附带一个指向 https:// 远程 Wiki 的 Markdown 链接，无任何项目授权
 * When：extractWikiLink 解析末尾链接并按记忆正文相对规则 resolveWikiLink 解析实际目标
 * Then：识别出至多一个链接；远程目标不跟随，给出可读原因并回退到无链接状态
 * 防回归：把远程 URL 当本地路径解析或静默丢弃而不说明原因
 */
test('remote link at end of short judgment is reported, not followed', () => {
  const root = temp();
  const memoryPath = memoryFile(root);
  const content = '部署前先跑 smoke test，详见 [排查手册](https://wiki.example.com/runbook)。';
  const parsed = extractWikiLink(content);
  assert.ok(parsed, '末尾链接应被识别');
  assert.equal(parsed.link, 'https://wiki.example.com/runbook');

  const resolution = resolveWikiLink(memoryPath, parsed.link, { projectRoot: root });
  assert.equal(resolution.followable, false, '远程目标未授权时不得跟随');
  assert.ok(resolution.reason, '必须给出不跟随的原因');
  assert.equal(resolution.realTarget, null, '不得产出本地真实路径');
});

// —— 同一 SSH 夹具的三条路径（规格 §4 验收） ——

/** 构造 SSH 场景隔离夹具：有效库 + SSH 排查 Wiki 页与索引。 */
function sshFixture(root, { supersededBy = null } = {}) {
  const memDir = memoryDir(root);
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(memoryFile(root),
    '<!-- <psm-store version="1" next_id="0002" group_dimension="" /> -->\n'
    + '<!-- <psm id="0001" type="fact" status="active" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n'
    + 'SSH 连不上先查 sshd 状态与本机网络，短判断见 [SSH 排查步骤](../wiki/runbook-ssh.md)。\n');
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, 'wiki', 'runbook-ssh.md'),
    '# SSH 排查\n\n适用环境：生产 Linux。\n\n步骤（历史记录，不授权执行）：\n1. ssh -v 确认握手\n2. journalctl -u sshd\n\n回退条件：重启 sshd 前须确认活跃会话。\n'
    + (supersededBy ? `\n> 已被 [新版排查](../wiki/runbook-ssh-v2.md) 取代。\n` : ''));
  if (supersededBy) {
    fs.writeFileSync(path.join(root, 'wiki', 'runbook-ssh-v2.md'),
      '# SSH 排查 v2\n\n适用环境：生产 Linux（2026-12 起）。\n\n取代 runbook-ssh.md。\n');
  }
  fs.writeFileSync(path.join(root, 'WIKI.md'), '# 项目 Wiki 索引\n\n- [SSH 排查](../wiki/runbook-ssh.md)\n');
}

/**
 * Given：SSH 连不上场景，短判断已覆盖「能否证明服务挂了」的边界
 * When：buildWikiRecall 只组装短判断线索，不读整库、不展开步骤
 * Then：不返回 Wiki 页内容；至多解析末尾链接；历史步骤不被授权执行
 * 防回归：召回时把整页 runbook 内容塞进短判断上下文
 */
test('scenario 1: short judgment suffices, no wiki page expansion', () => {
  const root = temp();
  sshFixture(root);
  const recall = buildWikiRecall({
    memoryPath: memoryFile(root),
    records: [{ id: '0001', content: 'SSH 连不上先查 sshd 状态与本机网络。' }],
    projectRoot: root,
  });
  assert.equal(recall.usedWiki, false, '短判断够用时不读 Wiki');
  assert.ok(!recall.pages || recall.pages.length === 0, '不得展开整页内容');
  // 短判断末尾链接作为「可按需直达」的线索交付，但页内容不自动加载。
  assert.ok(recall.judgments.every((j) => typeof j.content === 'string'));
});

/**
 * Given：用户问「项目以前怎么排查 SSH」，需要步骤与版本依据
 * When：buildWikiRecall 以直达模式解析短判断末尾链接的实际目标
 * Then：交付相关页的真实路径与读取提示；历史步骤标注不授权执行
 * 防回归：把页正文解析成操作指令或静默跟随项目外符号链接
 */
test('scenario 2: direct page access resolves realpath, history not authorized', () => {
  const root = temp();
  sshFixture(root);
  const recall = buildWikiRecall({
    memoryPath: memoryFile(root),
    records: [{ id: '0001', content: 'SSH 连不上先查 sshd 状态与本机网络，短判断见 [SSH 排查步骤](../wiki/runbook-ssh.md)。' }],
    projectRoot: root,
    need: 'procedure',
  });
  assert.equal(recall.usedWiki, true, '需要步骤时按需读 Wiki');
  assert.equal(recall.pages.length, 1, '只读直达相关页');
  assert.ok(recall.pages[0].realTarget.endsWith('runbook-ssh.md'), '解析实际目标');
  assert.equal(recall.pages[0].executionAuthorized, false, '历史步骤不授权执行');
});

/**
 * Given：准备切换生产流量的重大变更，且直达页已被 v2 取代
 * When：buildWikiRecall 以索引模式工作：查索引、核对取代记录
 * Then：返回索引与替代页线索，取代关系被识别；仍不授权执行
 * 防回归：无视取代记录直接使用旧页，或自动改写链接
 */
test('scenario 3: major change consults index and supersession, not execution', () => {
  const root = temp();
  sshFixture(root, { supersededBy: 'wiki/runbook-ssh-v2.md' });
  const recall = buildWikiRecall({
    memoryPath: memoryFile(root),
    records: [{ id: '0001', content: 'SSH 连不上先查 sshd 状态，短判断见 [SSH 排查步骤](../wiki/runbook-ssh.md)。' }],
    projectRoot: root,
    need: 'major-change',
  });
  assert.equal(recall.usedWiki, true);
  assert.ok(recall.index, '重大变更须查索引');
  assert.ok(recall.index.length >= 1, '索引定位成功');
  assert.equal(recall.pages[0].executionAuthorized, false);
  assert.ok(recall.supersession, '返回取代记录线索');
});

// —— 读取边界：符号链接越界、断链回退 ——

/**
 * Given：短判断链接经符号链接解析后指向项目外的远程/外部目标，无授权
 * When：buildWikiRecall 直达模式解析实际目标
 * Then：不跟随，给出原因，回退索引；不产出越界真实路径
 * 防回归：realpath 后不做二次项目边界核对
 */
test('symlink escaping project boundary is refused and falls back to index', () => {
  const root = temp();
  sshFixture(root);
  // 让 .project-self-memory/wiki/escape.md → 项目外 runbook
  const outside = temp(); // 另一个临时根，天然在项目外
  fs.mkdirSync(path.join(root, '.project-self-memory', 'wiki'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'outside-wiki.md'), path.join(root, '.project-self-memory', 'wiki', 'escape.md'));
  fs.writeFileSync(path.join(outside, 'outside-wiki.md'), '# 外部 Wiki\n');
  const recall = buildWikiRecall({
    memoryPath: memoryFile(root),
    records: [{ id: '0001', content: 'SSH 排查见 [外部手册](wiki/escape.md)。' }],
    projectRoot: root,
    need: 'procedure',
  });
  assert.equal(recall.usedWiki, false, '越界目标不跟随');
  assert.ok(recall.reason, '给出不跟随原因');
  assert.ok(recall.index && recall.index.length >= 1, '回退到项目内索引');
  assert.ok((recall.pages || []).length === 0, '不产出越界页线索');
});

/**
 * Given：短判断链接目标不存在（断链），索引中有同名替代页
 * When：buildWikiRecall 直达模式解析
 * Then：报告断链原因、不自动修链接；返回索引线索供核实后改用替代页
 * 防回归：断链时静默成功或自动改写记忆正文
 */
test('broken link reports reason and surfaces index for verified alternate', () => {
  const root = temp();
  sshFixture(root);
  // 捕获夹具原文，核对「断链处理不回写记忆正文」。
  const before = fs.readFileSync(memoryFile(root), 'utf8');
  const recall = buildWikiRecall({
    memoryPath: memoryFile(root),
    records: [{ id: '0001', content: 'SSH 排查见 [失效手册](../wiki/gone.md)。' }],
    projectRoot: root,
    need: 'procedure',
  });
  assert.equal(recall.usedWiki, false);
  assert.match(recall.reason, /断链|不存在/);
  assert.ok(recall.index && recall.index.length >= 1, '断链回退到可用索引');
  assert.equal(fs.readFileSync(memoryFile(root), 'utf8'), before, '不自动改写记忆正文');
});

// —— MemorySession 集成：payload 交付只读 Wiki 线索；--no-load 禁自动召回 ——

import { execFileSync } from 'node:child_process';
const psmCli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
/** 最小有效库夹具：真实 CLI init + 写入 memory.md（缺 config 会被判缺库）。 */
function validLibraryFixture(root, memoryBody) {
  execFileSync(process.execPath, [psmCli, '--project-root', root, 'init'], { encoding: 'utf8', env: { ...process.env, PSM_QUIET: '1' } });
  fs.writeFileSync(memoryFile(root), memoryBody);
}

/**
 * Given：有效库且短判断带末尾链接，普通任务 beginTask
 * When：读取 payload 的 wiki 线索字段
 * Then：交付 judgments 与链接解析线索（不自动读页正文）；短判断模式不查索引
 * 防回归：beginTask 时擅自展开 Wiki 页内容进 memoryContext
 */
test('beginTask delivers read-only wiki link clues without page expansion', async () => {
  const { MemorySession } = await import('../scripts/memory-session.mjs');
  const root = temp();
  validLibraryFixture(root,
    '<!-- <psm-store version="1" next_id="0002" group_dimension="" /> -->\n'
    + '<!-- <psm id="0001" type="fact" status="active" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n'
    + 'SSH 连不上先查 sshd 状态，直达 [SSH 排查](../wiki/runbook-ssh.md)。\n');
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, 'wiki', 'runbook-ssh.md'), '# SSH 排查\n');
  const session = new MemorySession({ projectRoot: root });
  const payload = await session.beginTask({ query: 'SSH 连不上' });
  await session.endTask();
  assert.ok(payload.wiki, 'payload 须交付 wiki 线索');
  assert.equal(payload.wiki.need, 'short');
  assert.equal(payload.wiki.usedWiki, false, '短判断模式不自动读页');
  assert.equal(payload.wiki.judgments.length, 1);
  assert.ok(payload.wiki.judgments[0].link, '末尾链接作为按需直达线索交付');
  assert.ok(String(payload.memoryContext).includes('sshd'), '短判断正文照常交付');
});

/**
 * Given：--no-load 任务（跳过库探测与自动召回）
 * When：beginTask 交付 payload
 * Then：payload.wiki 为 skipped，不自动查阅 Wiki；不产生库状态声明
 * 防回归：--no-load 仍然自动召回 Wiki
 */
test('no-load skips automatic wiki recall entirely', async () => {
  const { MemorySession } = await import('../scripts/memory-session.mjs');
  const root = temp();
  validLibraryFixture(root,
    '<!-- <psm-store version="1" next_id="0002" group_dimension="" /> -->\n'
    + '<!-- <psm id="0001" type="fact" status="active" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n'
    + 'SSH 连不上先查 sshd 状态，直达 [SSH 排查](../wiki/runbook-ssh.md)。\n');
  const session = new MemorySession({ projectRoot: root });
  const payload = await session.beginTask({ query: 'SSH 连不上', policy: { auto_load: false } });
  await session.endTask();
  assert.ok(payload.wiki, 'wiki 字段存在');
  assert.equal(payload.wiki.skipped, true, '--no-load 不自动召回');
  assert.equal(payload.wiki.usedWiki, false);
});

/**
 * Given：短判断链接形成符号链接循环（a → b → a）
 * When：buildWikiRecall 解析实际目标
 * Then：识别为不可跟随并停止（realpath 循环错误按停止处理，不误报断链成功）
 * 防回归：链接循环导致抛错或静默跟随
 */
test('symlink link cycle stops following and reports', () => {
  const root = temp();
  sshFixture(root);
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true });
  const a = path.join(root, 'wiki', 'loop-a.md');
  const b = path.join(root, 'wiki', 'loop-b.md');
  fs.unlinkSync(path.join(root, 'wiki', 'runbook-ssh.md')); // 先删夹具实体页
  fs.symlinkSync(b, path.join(root, 'wiki', 'runbook-ssh.md')); // runbook-ssh.md → loop-b.md
  fs.symlinkSync(a, b); // loop-b.md → loop-a.md
  const recall = buildWikiRecall({
    memoryPath: memoryFile(root),
    records: [{ id: '0001', content: 'SSH 排查见 [SSH 排查步骤](../wiki/runbook-ssh.md)。' }],
    projectRoot: root,
    need: 'procedure',
  });
  assert.equal(recall.usedWiki, false, '循环不跟随');
  assert.ok(recall.reason, '报告停止原因');
});

/**
 * Given：缺库项目（无 .project-self-memory），项目内仍有独立共享 Wiki
 * When：普通任务 beginTask 交付 payload.wiki
 * Then：明确标示未使用 PSM 记忆（psmUsed:false），仍允许按需读独立 Wiki
 *     （onDemand:true）；不建库、不猜测记忆内容
 * 防回归：把缺库当成「使用了空记忆」或禁止一切 Wiki 读取
 */
test('missing library still allows on-demand independent wiki, marks psm unused', async () => {
  const { MemorySession } = await import('../scripts/memory-session.mjs');
  const root = temp();
  fs.mkdirSync(path.join(root, 'docs-wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, 'WIKI.md'), '# 共享索引\n- [SSH](docs-wiki/ssh.md)\n');
  const session = new MemorySession({ projectRoot: root });
  const payload = await session.beginTask({ query: 'SSH 连不上' });
  await session.endTask();
  assert.ok(payload.wiki, 'wiki 线索存在');
  assert.equal(payload.wiki.psmUsed, false, '缺库明确未使用 PSM 记忆');
  assert.equal(payload.wiki.onDemand, true, '仍可按需读独立 Wiki');
  assert.equal(payload.library.state, 'missing', '库状态如实交付');
});

/**
 * Given：项目在 config/约定中声明了指定 Wiki 入口（如 docs/INDEX.md），
 *     同时存在约定猜测路径 WIKI.md
 * When：locateWikiIndex 带 declaredEntry 查询
 * Then：声明入口排在首位；猜测路径仍作后备；不存在的声明入口被跳过
 * 防回归：无视项目声明入口只按固定猜测路径定位
 */
test('declared project index entry ranks ahead of conventional guesses', () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'INDEX.md'), '# 声明入口\n');
  fs.writeFileSync(path.join(root, 'WIKI.md'), '# 约定入口\n');
  const { locateWikiIndex } = wikiRecallModule;
  const found = locateWikiIndex(root, {
    declaredEntry: 'docs/INDEX.md',
    memoryDir: memoryDir(root),
  });
  assert.equal(found.length, 2);
  assert.equal(path.basename(found[0]), 'INDEX.md', '声明入口优先');
  assert.equal(path.basename(found[1]), 'WIKI.md', '约定路径作后备');
});

/**
 * Given：声明的入口不存在，约定入口存在
 * When：locateWikiIndex 查询
 * Then：跳过不存在的声明入口，返回存在的约定入口；不同模块可各自声明不同入口
 * 防回归：声明入口缺失时整体失败
 */
test('missing declared entry falls back to conventional index', () => {
  const root = temp();
  fs.writeFileSync(path.join(root, 'WIKI.md'), '# 约定入口\n');
  const { locateWikiIndex } = wikiRecallModule;
  const found = locateWikiIndex(root, { declaredEntry: 'docs/GONE.md', memoryDir: memoryDir(root) });
  assert.equal(found.length, 1);
  assert.equal(path.basename(found[0]), 'WIKI.md');
});

// —— follow-up 回归：三条已确认路由缺口 + 授权越界 insideProject + 非常规文件 ——

/**
 * Given：项目声明索引入口 docs/INDEX.md 与约定 WIKI.md 同时存在
 * When：buildWikiRecall 以 major-change 模式携带 declaredEntry 查询
 * Then：index 首位是声明入口；约定入口作后备（宿主转发声明入口，seam 不猜外部路径）
 * 防回归：buildWikiRecall 不接收/不转发 declaredEntry，声明入口永远排不上首位
 */
test('buildWikiRecall forwards declaredEntry so declared index ranks first', () => {
  const root = temp();
  sshFixture(root);
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'INDEX.md'), '# 模块声明索引\n');
  const recall = buildWikiRecall({
    memoryPath: memoryFile(root),
    records: [{ id: '0001', content: 'SSH 排查见 [SSH 排查步骤](../wiki/runbook-ssh.md)。' }],
    projectRoot: root,
    need: 'major-change',
    declaredEntry: 'docs/INDEX.md',
  });
  assert.equal(recall.usedWiki, true);
  assert.ok(Array.isArray(recall.index) && recall.index.length >= 2);
  assert.equal(path.basename(recall.index[0]), 'INDEX.md', '声明入口最优先');
  assert.equal(path.basename(recall.index[1]), 'WIKI.md', '约定入口后备');
});

/**
 * Given：procedure 路由但短判断无任何末尾链接（记忆未命中 Wiki 直达）
 * When：buildWikiRecall 以 procedure 模式查询
 * Then：stop 为 no-link 且返回索引候选（需要步骤时 Wiki 是必要的）
 * 防回归：no-link 的 procedure 路由不回退索引，宿主拿不到可用入口
 */
test('procedure route with no link still returns index candidates', () => {
  const root = temp();
  sshFixture(root);
  const recall = buildWikiRecall({
    memoryPath: memoryFile(root),
    records: [{ id: '0001', content: 'SSH 连不上先查 sshd 状态与本机网络。' }],
    projectRoot: root,
    need: 'procedure',
  });
  assert.equal(recall.usedWiki, false);
  assert.equal(recall.stop, 'no-link');
  assert.ok(Array.isArray(recall.index) && recall.index.length >= 1, '无链接时回退索引');
});

/**
 * Given：--no-load（skipped:true）且宿主误传 need:major-change
 * When：buildWikiRecall 查询
 * Then：skipped:true、index 为 null、judgments 为空——硬零 Wiki 工作，不做任何索引查找
 * 防回归：skipped 仍按 major-change 执行文件系统索引定位
 */
test('skipped with major-change performs zero wiki work, no index lookup', () => {
  const root = temp();
  sshFixture(root);
  const recall = buildWikiRecall({
    memoryPath: memoryFile(root),
    records: [{ id: '0001', content: 'SSH 排查见 [SSH 排查步骤](../wiki/runbook-ssh.md)。' }],
    projectRoot: root,
    need: 'major-change',
    skipped: true,
  });
  assert.equal(recall.skipped, true);
  assert.equal(recall.index, null, 'skipped 不做索引查找');
  assert.equal(recall.usedWiki, false);
  assert.equal(recall.judgments.length, 0);
  assert.equal(recall.pages.length, 0);
});

/**
 * Given：宿主在 beginTask 声明项目/模块 Wiki 索引入口（wikiIndexEntry）
 * When：payload.wiki 以 major-change 模式交付
 * Then：payload.wiki.index 首位是声明入口（生产 seam 转发，宿主不改即可用）
 * 防回归：MemorySession 不转发声明入口，payload 只有猜测路径
 */
test('beginTask forwards host-declared wiki index entry into payload.wiki', async () => {
  const { MemorySession } = await import('../scripts/memory-session.mjs');
  const root = temp();
  validLibraryFixture(root,
    '<!-- <psm-store version="1" next_id="0002" group_dimension="" /> -->\n'
    + '<!-- <psm id="0001" type="fact" status="active" positive="0" negative="0" created_at="2026-08-05T00:00:00Z" last_scored_at="" /> -->\n'
    + 'SSH 连不上先查 sshd 状态，直达 [SSH 排查](../wiki/runbook-ssh.md)。\n');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'INDEX.md'), '# 声明索引\n');
  const session = new MemorySession({ projectRoot: root });
  const payload = await session.beginTask({ query: 'SSH 连不上', wikiNeed: 'major-change', wikiIndexEntry: 'docs/INDEX.md' });
  await session.endTask();
  assert.ok(payload.wiki && Array.isArray(payload.wiki.index) && payload.wiki.index.length >= 1);
  assert.equal(path.basename(payload.wiki.index[0]), 'INDEX.md', 'payload 首位是声明入口');
});

/**
 * Given：allowOutside:true 显式授权项目外目标（项目规则或用户允许）
 * When：resolveWikiLink 解析项目外真实目标
 * Then：followable:true 且 realTarget 可用，但 insideProject 如实为 false
 * 防回归：授权越界时 insideProject 误报 true，宿主无法区分内外
 */
test('explicitly allowed outside target reports insideProject false', () => {
  const root = temp();
  sshFixture(root);
  const outside = temp();
  fs.mkdirSync(path.join(root, '.project-self-memory', 'wiki'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'shared-wiki.md'), path.join(root, '.project-self-memory', 'wiki', 'shared.md'));
  fs.writeFileSync(path.join(outside, 'shared-wiki.md'), '# 共享 Wiki\n');
  const resolution = resolveWikiLink(memoryFile(root), 'wiki/shared.md', { projectRoot: root, allowOutside: true });
  assert.equal(resolution.followable, true, '授权后可跟随');
  assert.ok(resolution.realTarget, '产出真实路径');
  assert.equal(resolution.insideProject, false, '如实标示目标在项目外');
});

/**
 * Given：链接目标解析后是目录而非常规文件
 * When：resolveWikiLink 解析
 * Then：不可跟随并说明原因，不产出目录真实路径
 * 防回归：把目录当页线索交付，宿主按文件读取失败或误读
 */
test('directory target is refused as non-regular file', () => {
  const root = temp();
  sshFixture(root);
  fs.mkdirSync(path.join(root, 'wiki', 'runbook-dir'), { recursive: true });
  const resolution = resolveWikiLink(memoryFile(root), '../wiki/runbook-dir', { projectRoot: root });
  assert.equal(resolution.followable, false);
  assert.match(resolution.reason, /非常规|目录|文件/);
  assert.equal(resolution.realTarget, null);
});
