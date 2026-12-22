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
    t.after(() => { /* 夹具生命周期由同一测试负责。 */ });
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
}
