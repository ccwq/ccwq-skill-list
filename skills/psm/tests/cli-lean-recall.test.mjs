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

  // Given：定义排在同主体运维记录之后，正文有分类前缀。
  // When：用默认入口或兼容 JSON 查询内部术语。
  // Then：文本只给定义原文一次；JSON 仍可看运维候选；源库不变。
  test(`${entry}: 只交付适用定义`, (t) => {
    const definition = '[area=relay] quill-gate 是内部消息转发器。';
    const { run, memory, contents } = fixture(t, ['quill-gate 续证书前需要切流。', definition]);
    assert.equal(run('recall', '--', '什么是 quill-gate').trimEnd(), `[0002][事实][+0/-0] ${definition}`);
    assert.equal(run('recall', '--', 'What is quill-gate?').trimEnd(), `[0002][事实][+0/-0] ${definition}`);
    assert.match(JSON.parse(run('recall', '--json', '--', '什么是 quill-gate')).memoryContext, /续证书/);
    assert.equal(fs.readFileSync(memory, 'utf8'), contents);
  });

  // Given：库内两条同主体、互斥且无法消解的定义，正文合计超出首轮预算。
  // When：从公开 CLI 入口做定义查询。
  // Then：先报冲突并提示详查，争议双方正文都不交付，预算不掩盖冲突。
  test(`${entry}: 超预算前先报冲突`, (t) => {
    const filler = '补充说明。'.repeat(100);
    const { run, memory, contents } = fixture(t, [
      `quill-gate 是内部消息转发器。${filler}`,
      `quill-gate 是外部流量网关。${filler}`,
    ]);
    const out = run('recall', '--', '什么是 quill-gate');
    assert.ok(!out.includes('内部消息转发器'), '冲突时不得交付争议正文');
    assert.ok(!out.includes('外部流量网关'), '冲突时不得交付争议正文');
    assert.match(out, /冲突/);
    assert.equal(fs.readFileSync(memory, 'utf8'), contents);
  });

  // Given：六条同主题记忆和一个固定索引里的可用页面，部分原文线索超长。
  // When：显式定位、按编号读取、再用相同查询定向读页。
  // Then：简表合计至多五项且保留省略号；定向读取仅交付所选内容，不授权执行。
  test(`${entry}: 简表有界并可定向读取`, (t) => {
    const subject = 'quill-gate';
    const records = Array.from({ length: 6 }, (_, i) => `${subject} 检查 ${i} ${'界𠮷'.repeat(45)}。`);
    const { root, run, result, memory, contents } = fixture(t, records);
    const wiki = path.join(root, '.psm', 'wiki');
    fs.mkdirSync(wiki);
    fs.writeFileSync(path.join(wiki, 'index.md'), `# Wiki\n- [${subject} ${'界𠮷'.repeat(45)}](checks.md)\n`);
    fs.writeFileSync(path.join(wiki, 'checks.md'), '# 单页核对记录\n');
    const first = run('recall', '--', subject);
    assert.match(first, /弱命中/);
    assert.doesNotMatch(first, /checks\.md|界/);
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
    const output = run('recall', '--wiki-page', 'checks.md', '--', subject);
    assert.match(output, /单页核对记录/);
    assert.match(output, /不构成执行授权/);
    const stale = result('recall', '--wiki-page', 'checks.md', '--', 'different-subject');
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /stale-candidate/);
    assert.equal(stale.stdout, '');
    assert.equal(fs.readFileSync(memory, 'utf8'), contents);
  });

  // Given：库处于待迁移、缺失、损坏等状态，或用户禁用读取。
  // When：通过默认召回查看状态（正文中含伪选项）。
  // Then：状态可区分，待迁移非零退出，禁用时不因旧库而探测或失败。
  test(`${entry}: 状态区分且正文不参与选项解析`, (t) => {
    const { root, memory, run, result } = fixture(t, ['quill-gate 是消息转发器。']);
    assert.match(run('recall', '--', '--json --project-root X:/not-used'), /没有相关/);
    fs.writeFileSync(memory, '无效文件\n');
    assert.match(run('recall', '--', '什么是 quill-gate'), /读取失败/);
    fs.renameSync(path.join(root, '.psm'), path.join(root, '.project-self-memory'));
    const pending = result('recall', '--', '什么是 quill-gate');
    assert.equal(pending.status, 1);
    assert.match(pending.stderr, /migrate-slot/);
    assert.match(run('recall', '--no-load', '--', '什么是 quill-gate'), /跳过/);
    fs.renameSync(path.join(root, '.project-self-memory'), path.join(root, 'backup'));
    assert.match(run('recall', '--', '什么是 quill-gate'), /缺少项目记忆库/);
    assert.deepEqual(fs.readdirSync(root), ['backup']);
  });
}
