import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entries = ['../scripts/memory.mjs', '../runtime-dist/psm-cli.js'];
for (const entry of entries) {
  function fixture(t, records) {
    const cli = fileURLToPath(new URL(entry, import.meta.url));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-lean-cli-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const args = (...argv) => [cli, '--project-root', root, ...argv];
    const run = (...argv) => execFileSync(process.execPath, args(...argv), { encoding: 'utf8' });
    run('init', '--no-gitignore');
    const memory = path.join(root, '.psm', 'memory.md');
    const id = (n) => String(n).padStart(4, '0');
    const contents = `<!-- <psm-store version="1" next_id="${id(records.length + 1)}" group_dimension="" /> -->\n`
      + records.map((body, i) => `<!-- <psm id="${id(i + 1)}" type="fact" status="active" positive="0" negative="0" created_at="2026-01-01T00:00:00Z" last_scored_at="" /> -->\n${body}\n`).join('');
    fs.writeFileSync(memory, contents);
    return { root, memory, contents, run, result: (...argv) => spawnSync(process.execPath, args(...argv), { encoding: 'utf8' }) };
  }

  // Given：同一主体有多条历史，另有一个仅在固定 Wiki 索引中的主题。
  // When：分别用旧的裸命令与 --json 查历史（含中英连写）和定向读页。
  // Then：两种写法输出相同的旧 JSON，历史不会被强命中筛掉，定向页保持 JSON。
  test(`${entry}: 裸命令保持历史检索和读页兼容`, (t) => {
    const { root, run } = fixture(t, ['quill-gate 续证书前需要切流。', 'quill-gate 历史排障先核对上游。']);
    for (const query of ['quill-gate有哪些历史经验', 'quill-gate 有哪些历史经验']) {
      const output = run('recall', '--', query);
      assert.equal(output, run('recall', '--json', '--', query));
      const result = JSON.parse(output);
      assert.match(result.memoryContext, /续证书/);
      assert.match(result.memoryContext, /核对上游/);
      assert.equal(result.selectionAudit.selected_count, 2);
    }
    const wiki = path.join(root, '.psm', 'wiki');
    fs.mkdirSync(wiki);
    fs.writeFileSync(path.join(wiki, 'index.md'), '# Wiki\n- [handover 独立索引条目](handover.md)\n');
    fs.writeFileSync(path.join(wiki, 'handover.md'), '# 历史交接\n');
    const first = JSON.parse(run('recall', '--', 'handover'));
    assert.deepEqual(first.wiki.candidates, [{ label: 'handover 独立索引条目', link: 'handover.md' }]);
    const lean = run('recall', '--lean', '--', 'handover');
    assert.match(lean, /没有相关项目记忆/);
    assert.match(lean, /Wiki handover\.md — handover 独立索引条目/);
    assert.doesNotMatch(lean, /# 历史交接|selectionAudit/);
    const page = run('recall', '--wiki-page', 'handover.md', '--', 'handover');
    assert.equal(page, run('recall', '--json', '--wiki-page', 'handover.md', '--', 'handover'));
    assert.equal(JSON.parse(page).executionAuthorized, false);
    assert.equal(JSON.parse(page).content, '# 历史交接\n');
  });

  // Given：同一主体有定义、历史和排障记录；兼容 JSON 会在 Wiki 判断中重复正文。
  // When：对定义、两种历史问法和具体排障，用相同输入比较裸召回和 --lean。
  // Then：精简输出逐字保留原检索的全部正文及顺序，不含重复正文或审计包装，且源库不变。
  test(`${entry}: 精简只减包装不减历史正文`, (t) => {
    const definition = '[area=relay] quill-gate 是内部消息转发器。';
    const history = 'quill-gate 续证书前需要切流。';
    const incident = 'quill-gate 报 502 时先核对上游。';
    const { run, memory, contents } = fixture(t, [definition, history, incident]);
    for (const [query, expected] of [
      ['quill-gate有哪些历史经验', [history, incident]],
      ['quill-gate 有哪些历史经验', [history, incident]],
      ['什么是 quill-gate', [definition]],
      ['quill-gate 报 502', [incident]],
    ]) {
      const normal = run('recall', '--', query);
      const { memoryContext, wiki } = JSON.parse(normal);
      const lean = run('recall', '--lean', '--', query);
      for (const body of expected) assert.ok(memoryContext.includes(body));
      assert.ok(wiki.judgments.some(({ content }) => content === expected[0]));
      assert.equal(lean, `${memoryContext}\n`);
      assert.ok(Buffer.byteLength(lean) < Buffer.byteLength(normal));
    }
    assert.equal(fs.readFileSync(memory, 'utf8'), contents);
  });

  // Given：两条同主体定义均在旧检索结果中，且正文合计超过旧实验的 800 字符限制。
  // When：对该查询使用 --lean，只改变交付格式。
  // Then：两个原文都保留，不加额外条数、字数限制或自动裁决。
  test(`${entry}: 精简不删减兼容召回中的相异定义`, (t) => {
    const filler = '补充说明。'.repeat(100);
    const { run, memory, contents } = fixture(t, [
      `quill-gate 是内部消息转发器。${filler}`,
      `quill-gate 是外部流量网关。${filler}`,
    ]);
    const query = '什么是 quill-gate';
    const { memoryContext } = JSON.parse(run('recall', '--', query));
    assert.match(memoryContext, /内部消息转发器/);
    assert.match(memoryContext, /外部流量网关/);
    assert.equal(run('recall', '--lean', '--', query), `${memoryContext}\n`);
    assert.equal(fs.readFileSync(memory, 'utf8'), contents);
  });

  // Given：六条同主体记忆和一个固定索引里的可用页面，部分原文线索超长。
  // When：显式定位、按编号读取，再用同一个零命中查询定向读取 Wiki。
  // Then：简表合计至多五项；精简与裸召回一样核对读页资格，不授权执行。
  test(`${entry}: 简表有界并可定向读取`, (t) => {
    const subject = 'quill-gate';
    const records = Array.from({ length: 6 }, (_, i) => `${subject} 检查 ${i} ${'界𠮷'.repeat(45)}。`);
    const { root, run, result, memory, contents } = fixture(t, records);
    const wiki = path.join(root, '.psm', 'wiki');
    fs.mkdirSync(wiki);
    fs.writeFileSync(path.join(wiki, 'index.md'), `# Wiki\n- [${subject} ${'界𠮷'.repeat(45)}](checks.md)\n`);
    fs.writeFileSync(path.join(wiki, 'checks.md'), '# 单页核对记录\n');
    const first = run('recall', '--lean', '--', subject);
    assert.match(first, /检查 0/);
    assert.doesNotMatch(first, /checks\.md/);
    const lines = run('recall', '--list', '--', subject).trimEnd().split(/\r?\n/u);
    assert.equal(lines.length, 5);
    assert.ok(lines.some((line) => line.startsWith('Wiki checks.md ')));
    for (const line of lines) {
      const excerpt = line.replace(/^(?:Wiki \S+|\[\d+\]) /u, '');
      assert.equal([...excerpt].length, 60);
      assert.ok(excerpt.endsWith('…'));
    }
    assert.match(run('read', '--ids', '0002'), /检查 1/);
    assert.doesNotMatch(run('read', '--ids', '0002'), /检查 0/);
    fs.appendFileSync(path.join(wiki, 'index.md'), '- [handover 检查交接](checks.md)\n');
    const output = run('recall', '--lean', '--wiki-page', 'checks.md', '--', 'handover');
    const page = JSON.parse(run('recall', '--wiki-page', 'checks.md', '--', 'handover'));
    assert.equal(output, `${page.content}（历史记录，仅供核对；不构成执行授权。）\n`);
    const stale = result('recall', '--lean', '--wiki-page', 'checks.md', '--', subject);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /stale-candidate/);
    assert.equal(stale.stdout, '');
    assert.equal(fs.readFileSync(memory, 'utf8'), contents);
  });

  // Given：直达页注明取代关系，固定 Wiki 索引也存在。
  // When：以重大变更模式分别使用裸命令和 --lean 召回。
  // Then：精简保留同一批候选、索引和取代线索，不交付未请求的页面正文。
  test(`${entry}: 精简保留重大变更的 Wiki 线索`, (t) => {
    const { root, run } = fixture(t, ['quill-gate 切流先核对上游。 [排障流程](wiki/checks.md)']);
    const wiki = path.join(root, '.psm', 'wiki');
    fs.mkdirSync(wiki);
    fs.writeFileSync(path.join(wiki, 'index.md'), '# Wiki\n- [quill-gate 新版流程](current.md)\n');
    fs.writeFileSync(path.join(wiki, 'checks.md'), '# 不在首轮交付的排障步骤\n已被 [新版流程](current.md) 取代。\n');
    fs.writeFileSync(path.join(wiki, 'current.md'), '# 当前步骤\n');
    const args = ['--wiki-need', 'major-change', '--', 'quill-gate 切流'];
    const normal = JSON.parse(run('recall', ...args));
    const lean = run('recall', '--lean', ...args);
    assert.ok(lean.startsWith(`${normal.memoryContext}\n`));
    assert.ok(normal.wiki.candidates.length > 0);
    for (const { link, label } of normal.wiki.candidates) assert.ok(lean.includes(`Wiki ${link} — ${label}`));
    assert.match(lean, /Wiki 索引：wiki\/index\.md/);
    assert.equal(normal.wiki.supersession.target, 'current.md');
    assert.match(lean, /取代线索：current\.md — 新版流程/);
    assert.doesNotMatch(lean, /不在首轮交付的排障步骤|# 当前步骤/);
  });

  // Given：旧 JSON、实验性精简和简表是互斥的输出入口。
  // When：混用输出选项，或者尝试在简表调用中读页。
  // Then：命令非零退出，不交付正文或候选。
  test(`${entry}: 拒绝混用召回输出入口`, (t) => {
    const { result } = fixture(t, ['quill-gate 是消息转发器。']);
    for (const flags of [['--lean', '--json'], ['--list', '--lean'], ['--list', '--json'], ['--list', '--wiki-page', 'checks.md']]) {
      const attempt = result('recall', ...flags, '--', '什么是 quill-gate');
      assert.equal(attempt.status, 1);
      assert.match(attempt.stderr, /不与.*组合/);
      assert.equal(attempt.stdout, '');
    }
  });

  // Given：有效库有可查到的记录，但项目配置关闭自动读取。
  // When：用 --lean 召回已知主题。
  // Then：说明读取被跳过，不把禁用报为无命中，也不交付正文。
  test(`${entry}: 精简报告配置停读`, (t) => {
    const { root, run } = fixture(t, ['quill-gate 是消息转发器。']);
    const config = path.join(root, '.psm', 'config.yaml');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(/^auto_load: true$/mu, 'auto_load: false'));
    const output = run('recall', '--lean', '--', '什么是 quill-gate');
    assert.match(output, /已跳过/);
    assert.doesNotMatch(output, /消息转发器|没有相关/);
  });

  // Given：库处于待迁移、缺失、损坏等状态，或用户禁用读取。
  // When：通过精简召回查看状态（正文中含伪选项）。
  // Then：状态可区分，待迁移即使禁用读取仍非零退出；缺库不因禁用读取而失败。
  test(`${entry}: 状态区分且正文不参与选项解析`, (t) => {
    const { root, memory, run, result } = fixture(t, ['quill-gate 是消息转发器。']);
    assert.match(run('recall', '--lean', '--', '--json --project-root X:/not-used'), /没有相关/);
    fs.writeFileSync(memory, '无效文件\n');
    assert.match(run('recall', '--lean', '--', '什么是 quill-gate'), /读取失败/);
    fs.renameSync(path.join(root, '.psm'), path.join(root, '.project-self-memory'));
    const pending = result('recall', '--lean', '--', '什么是 quill-gate');
    assert.equal(pending.status, 1);
    assert.match(pending.stderr, /migrate-slot/);
    for (const flags of [[], ['--json'], ['--lean']]) {
      const disabled = result('recall', ...flags, '--no-load', '--', '什么是 quill-gate');
      assert.equal(disabled.status, 1);
      assert.match(disabled.stderr, /migrate-slot/);
    }
    fs.renameSync(path.join(root, '.project-self-memory'), path.join(root, 'backup'));
    assert.match(run('recall', '--lean', '--no-load', '--', '什么是 quill-gate'), /跳过/);
    assert.match(run('recall', '--lean', '--', '什么是 quill-gate'), /缺少项目记忆库/);
    assert.deepEqual(fs.readdirSync(root), ['backup']);
  });
}
