import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// 两个交付面：单文件产物（实际交付面）与源码入口（维护面）。
// 主题整理依赖的「定点更新 + 索引定点修补」必须在两者上行为一致，
// 否则用户拿到的产物写不了旧引用与重复索引行。
const CLI_ENTRIES = [
  { label: '单文件产物 runtime-dist/psm-cli.js', cli: fileURLToPath(new URL('../runtime-dist/psm-cli.js', import.meta.url)) },
  { label: '源码入口 scripts/memory.mjs', cli: fileURLToPath(new URL('../scripts/memory.mjs', import.meta.url)) },
];

for (const entry of CLI_ENTRIES) {

/** 造一个有效库并返回常用路径与调用器。 */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-wiki-ops-'));
  t.diagnostic(`临时夹具：${root}`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [entry.cli, '--project-root', root, ...args], { encoding: 'utf8', timeout: 8000 });
  const json = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(run('init', '--no-gitignore').status, 0);
  const wiki = path.join(root, '.psm', 'wiki');
  const proposalFile = path.join(root, 'proposal.json');
  const write = (proposal) => fs.writeFileSync(proposalFile, JSON.stringify(proposal));
  const saveArgs = ['wiki', 'save', '--proposal-file', proposalFile];
  /** 预览并应用一份提案（受控写入的完整两步）。 */
  const apply = (proposal) => {
    write(proposal);
    const preview = json(...saveArgs);
    assert.equal(preview.status, 'ready', JSON.stringify(proposal));
    const result = json(...saveArgs, '--apply', preview.revision);
    assert.equal(result.status, 'written', JSON.stringify(proposal));
    return preview;
  };
  /** 索引行的行数（按整行计数）。 */
  const indexLines = () => fs.readFileSync(path.join(wiki, 'index.md'), 'utf8')
    .split('\n').filter((line) => line.trim() !== '');
  return { root, wiki, run, json, write, saveArgs, apply, indexLines };
}

/**
 * Given：库里已有一页指向旧页名，索引里也有对应条目
 * When：用 update 提案把页正文改成新页名（修旧引用）后预览并应用
 * Then：只改这一页正文，索引条目不被顺带改写
 * 防回归：旧引用无法被真正修掉，断链只能靠人工改文件
 */
test(`定点更新只改被授权的页正文（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n\n旧引用：[旧页](old.md)\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署\n\n新引用：[新页](new.md)\n',
    evidence: '改名后的同一条部署步骤',
  });
  const updatePreview = f.json(...f.saveArgs);
  assert.equal(updatePreview.status, 'ready');
  assert.equal(f.json(...f.saveArgs, '--apply', updatePreview.revision).status, 'written');

  assert.equal(fs.readFileSync(path.join(f.wiki, 'deploy.md'), 'utf8'), '# 部署\n\n新引用：[新页](new.md)\n');
  assert.equal(fs.readFileSync(path.join(f.wiki, 'index.md'), 'utf8'), '- [部署](deploy.md)\n');
});

/**
 * Given：预览通过后页正文被别的写入方改掉
 * When：仍用旧 revision 应用批准的更新提案
 * Then：整次拒绝并报冲突，页面保持外部改动，不被覆盖
 * 防回归：批准的版本号没有绑定现场正文，覆盖掉别人的改动
 */
test(`版本失配时拒绝覆盖已变化的页（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署（新）\n',
    evidence: '改名后的同一条部署步骤',
  });
  const updatePreview = f.json(...f.saveArgs);
  assert.equal(updatePreview.status, 'ready');
  // 现场漂移：预览与应用之间页正文被改。
  fs.writeFileSync(path.join(f.wiki, 'deploy.md'), '# 别人写的\n', 'utf8');

  const applied = f.run(...f.saveArgs, '--apply', updatePreview.revision);
  assert.equal(applied.status, 1);
  assert.match(applied.stderr, /PSM_CONFLICT/);
  assert.equal(fs.readFileSync(path.join(f.wiki, 'deploy.md'), 'utf8'), '# 别人写的\n');
});

/**
 * Given：update 提案指向一个库里不存在的页
 * When：预览并应用
 * Then：预览报冲突，应用整次拒绝，零写入
 * 防回归：update 被当成新建，绕过新建页的索引与证据要求
 */
test(`update 目标不存在时报冲突且不写入（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.write({ op: 'update', path: 'missing.md', content: '# 不存在\n', evidence: '尝试更新' });
  assert.equal(f.json(...f.saveArgs).status, 'conflict');
  const applied = f.run(...f.saveArgs, '--apply', 'deadbeef');
  assert.equal(applied.status, 1);
  assert.equal(fs.existsSync(path.join(f.wiki, 'missing.md')), false);
});

/**
 * Given：固定索引里有一行同义重复条目，另有一行用途不同的条目
 * When：用索引定点修补把重复的那一行整行移除
 * Then：只移除完全相同的那一行，用途不同的行保留
 * 防回归：去重按前缀或模糊匹配误伤其它主题条目
 */
test(`索引定点修补只移除完全相同的行（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [
      { path: 'index.md', snippet: '- [部署](deploy.md)' },
      { path: 'index.md', snippet: '- [部署](deploy.md) — 灰度环境' },
    ],
  });
  const indexPath = path.join(f.wiki, 'index.md');
  assert.match(fs.readFileSync(indexPath, 'utf8'), /灰度环境/);

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '旧引用条目替换：该整行不再保留',
    indexRemovals: [{ snippet: '- [部署](deploy.md)', keep: 0 }],
  });
  const preview = f.json(...f.saveArgs);
  assert.equal(preview.status, 'ready');
  assert.equal(f.json(...f.saveArgs, '--apply', preview.revision).status, 'written');

  const index = fs.readFileSync(indexPath, 'utf8');
  assert.equal(index.includes('- [部署](deploy.md)\n'), false);
  assert.match(index, /- \[部署\]\(deploy\.md\) — 灰度环境/);
});

/**
 * Given：固定索引里同一条目重复出现两份（历史重复）
 * When：用索引定点修补做同义去重（保留一份）
 * Then：只保留一份，不是全空；其它行不受影响
 * 防回归：整行过滤把重复行一次删光，索引条目凭空消失
 */
test(`索引定点修补去重时保留一份（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });
  // 现场：同一条目重复两份（手工编辑或旧工具留下的重复）。
  fs.writeFileSync(path.join(f.wiki, 'index.md'), '- [部署](deploy.md)\n- [部署](deploy.md)\n- [别页](other.md)\n', 'utf8');

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '同义重复条目去重',
    indexRemovals: [{ snippet: '- [部署](deploy.md)', keep: 1 }],
  });
  const preview = f.json(...f.saveArgs);
  assert.equal(preview.status, 'ready');
  assert.equal(f.json(...f.saveArgs, '--apply', preview.revision).status, 'written');

  const lines = f.indexLines();
  assert.equal(lines.filter((line) => line === '- [部署](deploy.md)').length, 1, '重复行应只剩一份');
  assert.ok(lines.includes('- [别页](other.md)'), '无关行必须保留');
});

/**
 * Given：固定索引里只有一条带后缀的长行（短行是它的子串）
 * When：用索引追加补上短行条目
 * Then：短行按整行判定被补进去，与长行并存
 * 防回归：按子串判定追加，短行被长行吞掉，索引永远缺这一条
 */
test(`索引追加按整行判定（短行不被长行吞掉）（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md) — 灰度环境' }],
  });

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '补回漏收录的条目',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });
  const preview = f.json(...f.saveArgs);
  assert.equal(preview.status, 'ready');
  assert.equal(f.json(...f.saveArgs, '--apply', preview.revision).status, 'written');

  const lines = f.indexLines();
  assert.ok(lines.includes('- [部署](deploy.md)'), '短行条目必须被补进索引');
  assert.ok(lines.includes('- [部署](deploy.md) — 灰度环境'), '长行条目必须保留');
});

/**
 * Given：固定索引里长短两行并存
 * When：定点修补移除长行（keep=0）
 * Then：长行被移除，短行仍在
 * 防回归：按子串判定移除，删长行连短行一起删掉
 */
test(`移除长行后短行仍在（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [
      { path: 'index.md', snippet: '- [部署](deploy.md)' },
      { path: 'index.md', snippet: '- [部署](deploy.md) — 灰度环境' },
    ],
  });

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '旧的长条目不再保留',
    indexRemovals: [{ snippet: '- [部署](deploy.md) — 灰度环境', keep: 0 }],
  });
  const preview = f.json(...f.saveArgs);
  assert.equal(preview.status, 'ready');
  assert.equal(f.json(...f.saveArgs, '--apply', preview.revision).status, 'written');

  const lines = f.indexLines();
  assert.ok(lines.includes('- [部署](deploy.md)'), '短行条目必须保留');
  assert.equal(lines.includes('- [部署](deploy.md) — 灰度环境'), false, '长行条目应被移除');
});

/**
 * Given：预览通过后固定索引被别的写入方改过
 * When：仍用旧 revision 应用带索引修补的提案
 * Then：整次拒绝并报冲突，索引保持外部改动，不被按旧现场删行
 * 防回归：索引行现场没有绑定，批准的删行落在别人改过的索引上
 */
test(`索引现场漂移时拒绝删行（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '旧引用条目替换',
    indexRemovals: [{ snippet: '- [部署](deploy.md)', keep: 0 }],
  });
  const preview = f.json(...f.saveArgs);
  assert.equal(preview.status, 'ready');
  // 现场漂移：预览与应用之间索引被改。
  fs.writeFileSync(path.join(f.wiki, 'index.md'), '- [部署](deploy.md)\n- [别人加的](x.md)\n', 'utf8');

  const applied = f.run(...f.saveArgs, '--apply', preview.revision);
  assert.equal(applied.status, 1);
  assert.match(applied.stderr, /PSM_CONFLICT/);
  assert.match(fs.readFileSync(path.join(f.wiki, 'index.md'), 'utf8'), /别人加的/);
});

/**
 * Given：页已存在但固定索引漏了它的条目
 * When：用 update 提案只补索引追加
 * Then：索引条目被补上，页正文不被重写
 * 防回归：漏收录无法通过受控写入补齐
 */
test(`漏收录可通过索引追加补齐且不改正文（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });
  const pagePath = path.join(f.wiki, 'deploy.md');
  const before = fs.statSync(pagePath, { bigint: true });

  // 模拟漏收录：索引条目被外部清掉，页仍在。
  fs.writeFileSync(path.join(f.wiki, 'index.md'), '', 'utf8');
  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '补回漏掉的索引条目',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });
  const preview = f.json(...f.saveArgs);
  assert.equal(preview.status, 'ready');
  assert.equal(f.json(...f.saveArgs, '--apply', preview.revision).status, 'written');

  assert.match(fs.readFileSync(path.join(f.wiki, 'index.md'), 'utf8'), /- \[部署\]\(deploy\.md\)/);
  assert.equal(fs.statSync(pagePath, { bigint: true }).ino, before.ino);
});

/**
 * Given：固定索引文件整个不见了（页还在）
 * When：用索引定点修补删掉一条本就不在的索引行
 * Then：按幂等处理，报写入成功而不是部分失败，也不凭空造出空索引
 * 防回归：索引缺失被误判成「索引未完成」，正常操作被报成失败
 */
test(`索引缺失时定点修补按幂等处理（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });
  fs.rmSync(path.join(f.wiki, 'index.md'));

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署（补一句）\n',
    evidence: '同义重复条目去重',
    indexRemovals: [{ snippet: '- [部署](deploy.md)', keep: 0 }],
  });
  const preview = f.json(...f.saveArgs);
  assert.equal(preview.status, 'ready');
  assert.equal(f.json(...f.saveArgs, '--apply', preview.revision).status, 'written');
  assert.equal(fs.existsSync(path.join(f.wiki, 'index.md')), false, '幂等修补不应凭空造出空索引');
});

/**
 * Given：一次索引提交会把固定索引撑到 64 KiB 以上
 * When：预览同时更新正文和索引的提案
 * Then：在发出可执行版本前拒绝，正文和索引都保持原样
 * 防回归：索引体积无上限，写爆后索引再也读不全
 */
test(`索引超过 64 KiB 时整次拒绝且索引不变（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });
  const indexPath = path.join(f.wiki, 'index.md');
  const before = fs.readFileSync(indexPath, 'utf8');

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署（补索引）\n',
    evidence: '超大索引条目',
    indexUpdates: [{ path: 'index.md', snippet: 'x'.repeat(70 * 1024) }],
  });
  const preview = f.run(...f.saveArgs);
  assert.equal(preview.status, 1);
  assert.match(preview.stderr, /64 KiB/);
  assert.equal(fs.readFileSync(indexPath, 'utf8'), before, '索引必须保持原样');
  assert.equal(fs.readFileSync(path.join(f.wiki, 'deploy.md'), 'utf8'), '# 部署\n');
});

/**
 * Given：旧版提案用一个多行片段追加两条索引，含 Windows 换行
 * When：写入并再次预览同一提案
 * Then：两条索引都可读，不再重复追加，也不在正文落盘后才报错
 */
test(`兼容多行索引追加（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({ path: 'ops.md', content: '# 操作', evidence: '已核对',
    indexUpdates: [{ path: 'index.md', snippet: '- [操作](ops.md)\r\n- [步骤](ops.md#步骤)\r\n' }] });
  assert.deepEqual(f.indexLines().map(s => s.trim()), ['- [操作](ops.md)', '- [步骤](ops.md#步骤)']);
  assert.equal(f.json(...f.saveArgs).status, 'already-done');
});

/**
 * Given：固定索引 index.md 被换成指向真实页面的符号链接
 * When：用带索引写入的 update 提案预览并应用
 * Then：整次拒绝，链接目标页不被改写
 * 防回归：索引是链接时仍照写，经链接绕写真页
 */
test(`索引是链接时整次拒绝且不绕写真页（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });
  const indexPath = path.join(f.wiki, 'index.md');
  fs.rmSync(indexPath);
  try {
    fs.symlinkSync(path.join(f.wiki, 'deploy.md'), indexPath, 'file');
  } catch (error) {
    // 无符号链接权限的环境（Windows 未开开发者模式）跳过。
    t.skip(`无法创建符号链接：${error.message}`);
    return;
  }
  const pageBefore = fs.readFileSync(path.join(f.wiki, 'deploy.md'), 'utf8');

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署（新）\n',
    evidence: '经链接改索引',
    indexUpdates: [{ path: 'index.md', snippet: '- [新条目](x.md)' }],
  });
  const preview = f.run(...f.saveArgs);
  assert.equal(preview.status, 1);
  assert.match(preview.stderr, /PSM_ERROR/);
  assert.equal(fs.readFileSync(path.join(f.wiki, 'deploy.md'), 'utf8'), pageBefore, '链接目标页不得被改写');
});

/**
 * Given：提案没有索引动作（既不追加也不修补）
 * When：预览并应用该页正文更新
 * Then：固定索引一个字节都不动（无末尾换行也不被补上）
 * 防回归：没有索引动作也被重写索引，现场被顺手排版
 */
test(`无索引动作时索引一个字节都不动（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.apply({
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '确认后的部署步骤',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
  });
  const indexPath = path.join(f.wiki, 'index.md');
  // 现场索引没有末尾换行：任何重写都会改变它。
  fs.writeFileSync(indexPath, '- [部署](deploy.md)', 'utf8');
  const before = fs.readFileSync(indexPath, 'utf8');

  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署（新）\n',
    evidence: '只改正文',
  });
  const preview = f.json(...f.saveArgs);
  assert.equal(preview.status, 'ready');
  assert.equal(f.json(...f.saveArgs, '--apply', preview.revision).status, 'written');

  assert.equal(fs.readFileSync(indexPath, 'utf8'), before, '索引必须逐字节不变');
  assert.equal(fs.readFileSync(path.join(f.wiki, 'deploy.md'), 'utf8'), '# 部署（新）\n');
});

/**
 * Given：提案既追加某索引行，又要求把同一行整行移除（keep=0）
 * When：预览该提案
 * Then：整次拒绝并说明矛盾，零写入
 * 防回归：自相矛盾的提案被执行，执行结果取决于行序
 */
test(`追加与整行移除同一行时预览拒绝（${entry.label}）`, (t) => {
  const f = fixture(t);
  f.write({
    op: 'update',
    path: 'deploy.md',
    content: '# 部署\n',
    evidence: '自相矛盾的索引动作',
    indexUpdates: [{ path: 'index.md', snippet: '- [部署](deploy.md)' }],
    indexRemovals: [{ snippet: '- [部署](deploy.md)', keep: 0 }],
  });
  const result = f.run(...f.saveArgs);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PSM_ERROR/);
  assert.match(result.stderr, /矛盾/);
  assert.equal(fs.existsSync(f.wiki), false);
});

/**
 * Given：提案里出现未支持的操作或不合规的片段
 * When：预览该提案
 * Then：整次拒绝并说明原因，零写入
 * 防回归：物理删除或未支持的改动被静默执行
 */
test(`非法提案整次拒绝（${entry.label}）`, (t) => {
  const f = fixture(t);
  const cases = [
    { op: 'delete', path: 'deploy.md', evidence: '尝试物理删除' },
    { op: 'rename', path: 'deploy.md', content: '# x\n', evidence: '尝试改名' },
    { op: 'update', path: 'deploy.md', evidence: '缺少正文' },
    { op: 'update', path: 'deploy.md', content: '# x\n', evidence: '片段多行', indexRemovals: ['- a\n- b'] },
    { op: 'update', path: 'deploy.md', content: '# x\n', evidence: '保留份数为负', indexRemovals: [{ snippet: '- a', keep: -1 }] },
    { op: 'update', path: 'deploy.md', content: '# x\n', evidence: '保留份数非整数', indexRemovals: [{ snippet: '- a', keep: 1.5 }] },
    { op: 'update', path: 'deploy.md', content: '# x\n', evidence: '保留份数缺片段', indexRemovals: [{ keep: 1 }] },
    { path: 'deploy.md', content: '# x\n', evidence: '新建缺索引' },
  ];
  for (const proposal of cases) {
    f.write(proposal);
    const result = f.run(...f.saveArgs);
    assert.equal(result.status, 1, JSON.stringify(proposal));
    assert.match(result.stderr, /PSM_ERROR/);
  }
  assert.equal(fs.existsSync(f.wiki), false);
});

}
