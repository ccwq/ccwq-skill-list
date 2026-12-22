#!/usr/bin/env node
// 名称一致性回归：安装索引、插件入口、技能声明与调用名必须统一为 psm，旧名不得作为别名残留。
//
// 覆盖的接缝：仓库作为「可被安装与发现」的公开接口——目录名、SKILL.md frontmatter 声明名、
// marketplace/plugin 清单、根 README 安装索引与参数速查、`.env` MAIN_LIST、
// `scripts/validate-skill.mjs` argument-hint 强制清单、`skills-lock.json`、
// 技能内调用名与评测 `skill_name`。
// 不覆盖：技能内部行为（记忆/证据/标签/检索/查看器），由技能自身测试负责。
//
// 区分技能名与数据目录：旧名不得作为调用名，旧数据路径和明确的升级说明仍可出现。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const OLD_NAME = 'project-self-memory';
const NEW_NAME = 'psm';

// 旧名允许出现的上下文（改名不得波及）：
const ALLOWED_OLD_NAME_CONTEXTS = [
  '.project-self-memory', // 已有项目的兼容数据目录
  'docs/teach/project-self-memory', // 历史教学材料归档路径
  'skills/project-self-memory/', // 升级说明里指出的旧安装目录（提示旧入口失效）
  '# project-self-memory 自动化配置', // config.yaml 首行注释（用户已有配置内容）
  '# >>> project-self-memory cache >>>', // 项目 .gitignore 暂存区起始标记
  '# <<< project-self-memory cache <<<', // 项目 .gitignore 暂存区结束标记
];

function read(relative) {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

function readJson(relative) {
  return JSON.parse(read(relative));
}

function listFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, out);
    else out.push(full);
  }
  return out;
}

function skillTextFiles() {
  const skillDir = path.join(ROOT, 'skills', NEW_NAME);
  if (!fs.existsSync(skillDir)) return [];
  return listFiles(skillDir).filter((file) => !file.startsWith(path.join(skillDir, 'tests') + path.sep)
    && /\.(md|mjs|json|html)$/.test(file));
}

// 生成产物的来源模块与产物本身：本次改名不改它们的字节，产物在集成分支按合并后源码统一重建，
// 因此不参与旧名身份扫描（它们内部的源路径注释属于重建时一并刷新的内容）。
const GENERATED_SCOPE = [
  'skills/psm/runtime-dist/',
  'skills/psm/viewer-dist/',
  'skills/psm/scripts/build-runtime.mjs',
  'skills/psm/scripts/build-viewer.mjs',
  'skills/psm/scripts/evidence-ledger.mjs',
  'skills/psm/scripts/memory-cache.mjs',
  'skills/psm/scripts/memory-store.mjs',
  'skills/psm/scripts/viewer-page.mjs',
];

function isGeneratedScope(relative) {
  return GENERATED_SCOPE.some((scope) =>
    scope.endsWith('/') ? relative.startsWith(scope) : relative === scope,
  );
}

function frontmatterName(skillMd) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
  assert.ok(match, 'SKILL.md 必须有 frontmatter');
  const name = /^name:\s*(.+)$/m.exec(match[1]);
  return name ? name[1].trim() : '';
}

// 剔除允许上下文后，剩下的旧名出现即为「把旧名当技能身份」的别名残留。
function identityHits(text, { file } = {}) {
  let rest = text;
  if (file === 'skills/psm/references/setup.md') {
    rest = rest.replace('旧名（`project-self-memory`）替换差异', '旧名替换差异');
  } else if (file === 'skills/psm/scripts/setup-preflight.mjs') {
    for (const detection of [
      '/(psm|project-self-memory|项目经验)/i',
      '命中旧名 `project-self-memory` 即记录路径',
      "text.includes('project-self-memory')",
    ]) rest = rest.replace(detection, '');
  }
  for (const allowed of ALLOWED_OLD_NAME_CONTEXTS) rest = rest.split(allowed).join('');
  const hits = [];
  let index = rest.indexOf(OLD_NAME);
  while (index !== -1) {
    hits.push(rest.slice(Math.max(0, index - 20), index + OLD_NAME.length + 20));
    index = rest.indexOf(OLD_NAME, index + 1);
  }
  return hits;
}

test('技能目录名与声明名统一为 psm，且旧名技能目录不存在', () => {
  // Given：仓库已把技能改名为 psm
  // When：检查技能目录与 SKILL.md frontmatter 声明名
  // Then：目录是 skills/psm，声明名等于目录名，旧名目录不再存在
  assert.ok(fs.existsSync(path.join(ROOT, 'skills', NEW_NAME)), 'skills/psm 必须存在');
  assert.equal(
    fs.existsSync(path.join(ROOT, 'skills', OLD_NAME)),
    false,
    'skills/project-self-memory 必须已改名为 skills/psm，不保留旧名 skill',
  );
  const declared = frontmatterName(read(path.join('skills', NEW_NAME, 'SKILL.md')));
  assert.equal(declared, NEW_NAME, 'SKILL.md frontmatter name 必须等于目录名 psm');
});

test('插件与市场清单只登记 psm，无旧名条目或重复条目', () => {
  // Given：插件市场与主分组清单是安装与发现的入口
  // When：检查 marketplace.json 与由 .env 生成的 plugin.json
  // Then：条目名、source 路径与技能目录一致，旧名不再作为入口出现
  const market = readJson(path.join('.claude-plugin', 'marketplace.json'));
  const names = market.plugins.map((p) => p.name);
  assert.equal(new Set(names).size, names.length, 'marketplace 条目名不得重复');
  assert.equal(names.includes(OLD_NAME), false, 'marketplace 不得保留旧名条目');

  const psm = market.plugins.find((p) => p.name === NEW_NAME);
  assert.ok(psm, 'marketplace 必须有 psm 条目');
  assert.equal(psm.source, `./skills/${NEW_NAME}`, 'marketplace psm 的 source 必须是 ./skills/psm');
  assert.ok(psm.version, 'marketplace psm 必须声明版本');
  assert.deepEqual(identityHits(psm.description), [], 'marketplace 描述不得再把旧名当调用名');

  const plugin = readJson(path.join('.claude-plugin', 'plugin.json'));
  assert.ok(plugin.skills.includes(`./skills/${NEW_NAME}`), 'plugin.json 必须列出 ./skills/psm');
  assert.equal(plugin.skills.includes(`./skills/${OLD_NAME}`), false, 'plugin.json 不得再列旧名入口');
});

test('安装索引与参数速查使用 psm，详情链接可达', () => {
  // Given：根 README 是安装索引与参数速查
  // When：检查小节标题、锚点与详情链接
  // Then：速查小节是 ### psm，锚点为 #psm，详情链接指向 skills/psm 下的真实文件
  const readme = read('README.md');
  assert.ok(readme.includes('### psm'), 'README 参数速查必须有 psm 小节');
  assert.equal(readme.includes(`### ${OLD_NAME}`), false, 'README 参数速查不得保留旧名小节');
  assert.equal(identityHits(readme).length, 0, 'README 安装索引与速查不得出现旧名作为技能名');
  assert.ok(
    fs.existsSync(path.join(ROOT, 'skills', NEW_NAME, 'README.md')),
    'README 详情链接指向的 skills/psm/README.md 必须存在',
  );
  assert.ok(
    fs.existsSync(path.join(ROOT, 'skills', NEW_NAME, 'manual.html')),
    'README 详情链接指向的 skills/psm/manual.html 必须存在',
  );
});

test('主分组清单、校验清单与锁文件均登记 psm', () => {
  // Given：.env MAIN_LIST 决定主分组，validate-skill.mjs 强制 argument-hint，锁文件记录安装态
  // When：检查三处登记的名字
  // Then：都登记 psm，旧名不再出现在任何一处
  const env = read('.env');
  const mainList = /MAIN_LIST=([\s\S]*?)(?:\n\n|$)/.exec(env);
  assert.ok(mainList, '.env 必须定义 MAIN_LIST');
  const names = mainList[1].replace(/\\/g, ' ').split(',').map((n) => n.trim()).filter(Boolean);
  assert.ok(names.includes(NEW_NAME), 'MAIN_LIST 必须包含 psm');
  assert.equal(names.includes(OLD_NAME), false, 'MAIN_LIST 不得保留旧名');

  const validate = read(path.join('scripts', 'validate-skill.mjs'));
  assert.ok(validate.includes(`'${NEW_NAME}'`), 'argument-hint 强制清单必须登记 psm');
  assert.equal(validate.includes(`'${OLD_NAME}'`), false, '校验清单不得保留旧名');

  const lock = readJson('skills-lock.json');
  assert.ok(Object.keys(lock.skills).includes(NEW_NAME), '锁文件必须登记 psm');
  assert.equal(Object.keys(lock.skills).includes(OLD_NAME), false, '锁文件不得保留旧名');
});

test('技能内文档与评测只以 psm 作为调用名，旧名不作为别名残留', () => {
  // Given：技能内的文档、脚本、评测都可能被用户直接读到
  // When：逐文件检查用户可用入口，剔除兼容上下文与生成物，排除测试样本中的故意旧名
  // Then：没有任何一处把旧名当技能名、调用名或安装路径
  const files = skillTextFiles();
  assert.ok(files.length > 0, 'skills/psm 下必须有文档文件');
  for (const file of files) {
    const relative = path.relative(ROOT, file).split(path.sep).join('/');
    if (isGeneratedScope(relative)) continue;
    const hits = identityHits(fs.readFileSync(file, 'utf8'), { file: relative });
    assert.equal(hits.length, 0, `${relative} 仍把 ${OLD_NAME} 当作技能名/调用名：${hits.join(' | ')}`);
  }

  const skillReadme = read(path.join('skills', NEW_NAME, 'README.md'));
  assert.ok(skillReadme.includes('`$psm'), '技能 README 必须给出 $psm 调用示例');
  assert.ok(skillReadme.includes('`/psm'), '技能 README 必须给出 /psm 调用示例');
  assert.ok(skillReadme.includes('/plugin install psm '), '技能 README 必须给出 psm 的安装命令');

  const evals = readJson(path.join('skills', NEW_NAME, 'evals', 'evals.json'));
  assert.equal(evals.skill_name, NEW_NAME, 'evals.json 的 skill_name 必须是 psm');
});

test('4.0.0 单槽选址：数据目录唯一为 .psm，旧名只作迁移来源', () => {
  // Given：4.0.0 起旧目录名不再是有效库标识
  // When：检查选址常量、CLI 仍识别的既有标记与仓库忽略规则
  // Then：活动槽位只有 .psm；旧名仅以「待迁移来源」出现；用户既有 .gitignore
  //       屏蔽块标记不因改名而改写（改写会让旧块变孤儿并被追加重复内容）
  const selector = read(path.join('skills', NEW_NAME, 'scripts', 'data-root.mjs'));
  assert.match(selector, /SLOT = '\.psm'/, '活动库目录名必须是 .psm');
  assert.match(selector, /UNMIGRATED_SLOT = '\.project-self-memory'/, '旧名只作为待迁移来源保留');
  assert.ok(!/LEGACY_SLOT|NEW_SLOT/.test(selector), '双槽常量必须已移除');
  assert.ok(!/coexistence/.test(selector), '并存仲裁必须已移除');

  const cliCore = read(path.join('skills', NEW_NAME, 'scripts', 'psm-cli-core.mjs'));
  assert.ok(
    cliCore.includes('# >>> project-self-memory cache >>>') && cliCore.includes('# <<< project-self-memory cache <<<'),
    '.gitignore 暂存区标记属于用户既有文件内容，改名不得改写',
  );
  assert.ok(
    !cliCore.includes('builtinSelectDataRoot'),
    '选址不得再有第二份内置实现（两份实现曾导致语义漂移）',
  );

  const gitignore = read('.gitignore');
  assert.ok(gitignore.includes('/.psm/'), '活动库路径的忽略规则必须跟随新目录名');
});
