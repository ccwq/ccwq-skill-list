import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { readZipFile } from '../scripts/zip.mjs';

const root = path.resolve(import.meta.dirname, '..');
const active = 'agent-human-debug';
const retired = 'joint-debugging';
const source = `skills/${active}`;
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const readJson = (file) => JSON.parse(read(file));
const exists = (file) => fs.existsSync(path.join(root, file));

// Given：仓库合并了两套人机联调 Skill。
// When：用户从源码、插件市场或仓库主插件发现联调 Skill。
// Then：各入口只登记保留项，并指向可安装的 Skill；旧名称仅用于迁移提示。
test('联调 Skill 的安装索引只保留 agent-human-debug', () => {
  assert.ok(exists(`${source}/SKILL.md`));
  assert.ok(!exists(`skills/${retired}`));
  const marketplace = readJson('.claude-plugin/marketplace.json');
  const plugins = marketplace.plugins.filter(({ name }) => [active, retired].includes(name));
  assert.deepEqual(plugins.map(({ name, source }) => [name, source]), [[active, `./${source}`]]);
  const { skills } = readJson('.claude-plugin/plugin.json');
  assert.ok(skills.includes(`./${source}`));
  assert.ok(!skills.includes(`./skills/${retired}`));
  assert.ok(!Object.hasOwn(readJson('skills-lock.json').skills, retired));

  const readme = read('README.md');
  assert.match(readme, /^\| `agent-human-debug` \|.*\]\(skills\/agent-human-debug\/README\.md\)/m);
  assert.ok(exists(`${source}/README.md`));
  assert.match(readme, /^### agent-human-debug$/m);
  assert.doesNotMatch(readme, /^\| `joint-debugging` \||^### joint-debugging$/m);
});

// Given：用户可绕过插件市场，直接下载 ZIP 或从提示词汇编复制内容。
// When：检查这两类分发产物。
// Then：只剩保留项，且 ZIP 里的 Skill 入口与当前源码一致。
test('ZIP 与提示词不再分发 joint-debugging', () => {
  assert.ok(!exists(`skill-zips/${retired}.zip`));
  const archive = path.join(root, 'skill-zips', `${active}.zip`);
  assert.equal(readZipFile(archive, 'SKILL.md').toString('utf8').replace(/\r\n/g, '\n'),
    read(`${source}/SKILL.md`).replace(/\r\n/g, '\n'));

  const prompts = read('my-prompts.md');
  assert.match(prompts, /<agent-skill:agent-human-debug>/);
  assert.doesNotMatch(prompts, /<\/?agent-skill:joint-debugging>/);
});
