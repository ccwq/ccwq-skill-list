import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { planSetup, RULE_BLOCK, RULE_SENTENCE, LEGACY_RULE_SENTENCES, LEGACY_RULE_BLOCKS } from '../scripts/setup-preflight.mjs';
import { runSetup, planSetupWithSnapshot } from '../scripts/setup-runner.mjs';
import { renderLibraryReadme } from '../scripts/readme-template.mjs';

// 测试隔离根：os.tmpdir() 已由运行环境 TEMP/TMP/TMPDIR 指向本工单登记的
// .scratch/05-temp；每个用例结束自清理夹具，不触碰系统临时目录。
const tempRoots = new Set();
const temp = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psm-setup-'));
  tempRoots.add(root);
  return root;
};
afterEach(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 工单 13（spec §0.1）：原生接入不再依赖随包技能快照；预检不传
// snapshotRoot，无安装步骤。用户自行安装的其他技能入口保持原状、不阻塞 PSM。

/** 造一个空的隔离项目目录，返回绝对路径。 */
function freshProject(name) {
  const dir = path.join(temp(), `setup-${name}-`, 'project');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 项目树的只读快照：相对路径 → 内容摘要（目录含标记）。 */
function snapshotTree(root) {
  const out = {};
  const walk = (base) => {
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(base, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) { out[`${rel}/`] = 'dir'; walk(full); }
      else out[rel] = fs.statSync(full).size.toString();
    }
  };
  walk(root);
  return out;
}

/**
 * Given：项目缺库（目录不存在）、无根规则；项目里已有用户自行安装的
 *     `.claude/skills/ea` 入口（工单 13：PSM 不安装其他技能，
 *     已有入口即使冲突也不阻塞 PSM）
 * When：运行只读预检 planSetup
 * Then：返回计划——order 不含 install、库状态 missing、
 *       根规则 create、resume 无凭据、计划未被阻断；且项目树前后完全一致
 *       （零写入、零凭据落盘，已有用户自装入口字节不动）
 * 防回归：预检阶段偷跑建库，或把其他技能入口当成安装冲突阻塞 PSM（spec §0.1）
 */
test('缺库项目的只读预检返回计划且零写入', () => {
  const projectRoot = freshProject('absent');
  fs.mkdirSync(path.join(projectRoot, '.claude', 'skills', 'ea'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.claude', 'skills', 'ea', 'SKILL.md'), '# 用户自装的 ea\n');
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot });

  const after = snapshotTree(projectRoot);
  assert.deepEqual(after, before, '预检不得写入任何文件（含临时接入凭据）');

  assert.equal(plan.blocked, false, '其他技能入口不阻塞 PSM 原生接入');
  assert.equal(plan.library.state, 'missing');
  assert.equal(plan.library.action, 'init', '缺库时计划只补 init');
  assert.ok(!plan.order.includes('install'), '接入顺序不含安装步骤');
  assert.equal(plan.rootRule.action, 'create', '根 AGENTS.md 不存在时计划创建');
  assert.equal(plan.resume.credential, null, '预检阶段不落任何凭据');
  assert.deepEqual(plan.order, ['init', 'library-ignore', 'readme', 'root-rule'], '原生接入顺序：建库验证 → 库内忽略 → 库内说明 → 写根规则');
});

/**
 * Given：根 AGENTS.md 含提到 psm 的手写规则但缺标准提示句（无法判定等价）
 * When：运行只读预检
 * Then：rootRule 标记 conflict/action=confirm，整计划 blocked；项目树原样，
 *       不展示之外的任何写入路径被偷跑
 * 防回归：隐藏冲突被静默等价掉、确认前就追加或改写根规则（spec §3 步骤 1）
 */
test('手写规则冲突时预检只标记确认且零写入', () => {
  const projectRoot = freshProject('rule-conflict');
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), '# 规则\n- 用 psm 记录项目经验，格式自定\n');
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot });

  assert.equal(plan.rootRule.state, 'conflict');
  assert.equal(plan.rootRule.action, 'confirm', '冲突规则必须人工确认，不得自动追加');
  assert.equal(plan.blocked, true, '未确认的规则冲突应阻断接入');
  assert.deepEqual(snapshotTree(projectRoot), before, '确认前不得写任何文件');
});

/**
 * Given：根 AGENTS.md 只有无关规则、库缺失
 * When：运行预检
 * Then：rootRule.action=append（原样追加提示句）、equivalent=false、conflict=false；
 *       计划不被根规则阻断
 * 防回归：无关规则被误判为冲突导致永远无法自动接入
 */
test('无关规则的根文件计划原样追加提示句', () => {
  const projectRoot = freshProject('rule-append');
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), '# 项目\n- 用 TypeScript\n');

  const plan = planSetup({ projectRoot });

  assert.equal(plan.rootRule.state, 'appendable');
  assert.equal(plan.rootRule.action, 'append');
  assert.equal(plan.rootRule.conflict, false);
  assert.equal(plan.blocked, false);
});

/**
 * Given：已含逐字完整的标准标签块
 * When：运行预检
 * Then：rootRule.state=has-rule、action=skip——重跑不重复追加指令
 * 防回归：连续重跑向根规则重复追加同一块（spec「接入不因重跑重复追加指令」）
 */
test('标准标签块已存在时计划跳过根规则写入', () => {
  const projectRoot = freshProject('rule-equivalent');
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), `# 规则\n${RULE_BLOCK}\n`);

  const plan = planSetup({ projectRoot });

  assert.equal(plan.rootRule.state, 'has-rule');
  assert.equal(plan.rootRule.action, 'skip');
  assert.equal(plan.rootRule.equivalent, true);
});

/**
 * Given：根 AGENTS.md 里的标签块被改动过一个字（内容漂移）
 * When：运行只读预检
 * Then：rootRule.state=conflict、action=confirm、blocked=true，且零写入——
 *       逐字匹配只认完整标准块，漂移不得被当作等价跳过
 * 防回归：块被手改后重跑静默跳过，漂移内容留在项目里
 */
test('标签块被改动时按冲突处理且零写入', () => {
  const projectRoot = freshProject('rule-block-drift');
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), `# 规则\n${RULE_BLOCK.replace(/\n<\/psm>$/, '\n漂移一句\n</psm>')}\n`);
  const before = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');

  const plan = planSetup({ projectRoot });

  assert.equal(plan.rootRule.state, 'conflict');
  assert.equal(plan.rootRule.action, 'confirm');
  assert.equal(plan.blocked, true, '块漂移未确认前整体阻断');
  assert.equal(fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8'), before, '预检零写入');
});

/**
 * Given：根 AGENTS.md 装的是 5.0.x 的单行标准提示句（标签块之前的形态）
 * When：运行只读预检
 * Then：rootRule.state=legacy-rule、action=replace、附「单行句 → 标签块」差异预览、
 *       blocked=true——旧句与标准块不等价，展示差异获批才替换
 * 背景：5.1.0 起根规则是标签块；单行句不能当作等价跳过（等于让旧形态留在项目里）
 */
test('5.0.x 单行标准句按迁移差异处理：获批才替换为标签块', () => {
  const projectRoot = freshProject('rule-single-sentence');
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), `# 规则\n${RULE_SENTENCE}\n`);
  const before = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');

  const plan = planSetup({ projectRoot });

  assert.equal(plan.rootRule.state, 'legacy-rule');
  assert.equal(plan.rootRule.action, 'replace');
  assert.equal(plan.rootRule.equivalent, false);
  assert.equal(plan.rootRule.diffPreview.old, RULE_SENTENCE);
  assert.equal(plan.rootRule.diffPreview.new, RULE_BLOCK);
  assert.equal(plan.blocked, true, '替换未获批前整体阻断');
  assert.equal(fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8'), before, '预检零写入');
});

/**
 * Given：根 AGENTS.md 已装旧版「无条件先查」提示句（低噪声召回改造前安装的副本）
 * When：运行只读预检
 * Then：rootRule.state=legacy-rule、action=replace、附新旧句差异预览、blocked=true
 *       ——旧句与新门槛句不等价，必须展示差异获批才替换
 * 背景：旧句要求「非简单任务一律先召回」，与新门槛（项目历史可能实质改变结果才召回）
 *       冲突；既不能当作等价跳过（等于让无条件触发规则继续留在项目里），
 *       也不能静默改写既有项目规则。
 */
test('旧版无条件召回提示句按迁移差异处理：获批才替换', () => {
  const projectRoot = freshProject('rule-legacy');
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), `# 规则\n${LEGACY_RULE_SENTENCES[0]}\n`);
  const before = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');

  const plan = planSetup({ projectRoot });

  assert.equal(plan.rootRule.state, 'legacy-rule');
  assert.equal(plan.rootRule.action, 'replace');
  assert.equal(plan.rootRule.equivalent, false);
  assert.equal(plan.rootRule.diffPreview.new, RULE_BLOCK);
  assert.equal(plan.rootRule.diffPreview.old, LEGACY_RULE_SENTENCES[0]);
  assert.equal(plan.blocked, true, '替换未获批前整体阻断');
  assert.equal(fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8'), before, '预检零写入');
});

/**
 * Given：同一项目，用户看过旧句→标准块的差异预览并批准
 * When：runSetup confirmed=true
 * Then：ok=true；AGENTS.md 旧句被换成标准标签块，且块恰好出现一次；
 *       其余内容逐字节保留
 * 背景：迁移获批才落地，且不重复追加
 */
test('旧版提示句迁移获批后替换为标准标签块', () => {
  const projectRoot = freshProject('rule-legacy-apply');
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), `# 规则\n${LEGACY_RULE_SENTENCES[0]}\n`);
  const shown = planSetupWithSnapshot({ projectRoot });

  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: shown });

  assert.equal(outcome.ok, true, outcome.errors.join('；'));
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.ok(ruleText.includes(RULE_BLOCK), '标准标签块已写入');
  assert.ok(!ruleText.includes(LEGACY_RULE_SENTENCES[0]), '旧句被替换掉');
  assert.equal(ruleText.split(RULE_BLOCK).length - 1, 1, '标准块恰好出现一次');
  assert.ok(ruleText.startsWith('# 规则'), '其余内容逐字节保留');
});

function archivedPreIncrementalBlock() {
  // 增量召回改版前，从 5.2.x 发布模板提取的完整块摘要（UTF-8、LF，末尾无换行）。
  const digest = '7ef73fbee4ab051ee9f334aeb28f61538284bc49cf74368f07561433d9ad9daa';
  const matches = LEGACY_RULE_BLOCKS.filter((block) => createHash('sha256').update(block).digest('hex') === digest);
  assert.equal(matches.length, 1, '增量召回前的标准块须逐字归档且仅归档一次');
  return matches[0];
}

/**
 * Given：根 AGENTS.md 已装任一已发布旧版 `<psm>` 标准块，包括增量召回前的 5.2.x。
 * When：运行只读预检，再以批准的差异执行 runSetup。
 * Then：先展示差异且不写入；获批后整块替换为当前标准块，块外字节保持不变。
 */
test('旧版 <psm> 标准块按迁移差异处理并获批替换', () => {
  archivedPreIncrementalBlock();
  const prefix = '# 规则\n';
  const suffix = '\n\n- 用户说明不受迁移影响。\n';
  for (const [index, legacyBlock] of LEGACY_RULE_BLOCKS.entries()) {
    const projectRoot = freshProject(`rule-legacy-block-${index}`);
    const ruleFile = path.join(projectRoot, 'AGENTS.md');
    const before = `${prefix}${legacyBlock}${suffix}`;
    fs.writeFileSync(ruleFile, before);

    const plan = planSetupWithSnapshot({ projectRoot });
    assert.equal(plan.rootRule.state, 'legacy-rule');
    assert.equal(plan.rootRule.action, 'replace');
    assert.equal(plan.rootRule.diffPreview.old, legacyBlock);
    assert.equal(plan.rootRule.diffPreview.new, RULE_BLOCK);
    assert.equal(plan.blocked, true, '替换未获批前整体阻断');
    assert.equal(fs.readFileSync(ruleFile, 'utf8'), before, '预检零写入');
    assert.equal(fs.existsSync(path.join(projectRoot, '.psm')), false, '预检不建库');

    const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });
    assert.equal(outcome.ok, true, outcome.errors.join('；'));
    assert.equal(fs.readFileSync(ruleFile, 'utf8'), `${prefix}${RULE_BLOCK}${suffix}`);
  }
});

/**
 * Given：项目沿用 5.2.x 的 `<psm>` 块，但用户改过其中一条规则。
 * When：新版本预检根规则。
 * Then：保留人工确认路径，不把定制块归类为可替换的旧版标准块，也不写入文件。
 */
test('归档 5.2.x 标准块不匹配用户定制变体', () => {
  const projectRoot = freshProject('rule-legacy-block-custom');
  const ruleFile = path.join(projectRoot, 'AGENTS.md');
  const oldBlock = archivedPreIncrementalBlock();
  const custom = oldBlock.replace('继续任务。', '通知负责人后继续任务。');
  assert.notEqual(custom, oldBlock, '夹具须包含用户改动');
  fs.writeFileSync(ruleFile, custom);

  const before = snapshotTree(projectRoot);
  const plan = planSetupWithSnapshot({ projectRoot });
  assert.equal(plan.rootRule.state, 'conflict');
  assert.equal(plan.rootRule.action, 'confirm');
  assert.equal(plan.rootRule.diffPreview, undefined, '不得生成自动替换差异');
  assert.equal(plan.blocked, true);
  assert.equal(fs.readFileSync(ruleFile, 'utf8'), custom);
  assert.deepEqual(snapshotTree(projectRoot), before);
});

/**
 * Given：库半初始化（init 只跑了一半，缺 evidence.jsonl），无双入口
 * When：运行预检
 * Then：library.action=diagnose-only、blocked=true——半初始化只诊断，
 *       不经 setup 通道补写；双入口也不安装
 * 防回归：setup 把半初始化库当成可续建现场擅自补缺（spec §2 表格）
 */
test('半初始化库的接入只诊断不补写', () => {
  const projectRoot = freshProject('half');
  fs.mkdirSync(path.join(projectRoot, '.psm'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.psm', 'config.yaml'), 'version: 1\nauto_load: true\nauto_save: true\nauto_rate: true\n');
  fs.writeFileSync(path.join(projectRoot, '.psm', 'memory.md'), '<!-- <psm-store version="1" next_id="0001" group_dimension="" /> -->\n');
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot });

  assert.equal(plan.library.state, 'half_initialized');
  assert.equal(plan.library.action, 'diagnose-only');
  assert.equal(plan.blocked, true, '半初始化必须停下，不得继续安装或建库');
  assert.deepEqual(snapshotTree(projectRoot), before, '只诊断阶段零写入');
});


// ---- 切片 3：确认后的执行与中断恢复（spec §3 步骤 2–4） ----

/** 经真实 CLI 入口探测库状态（供执行结果断言用）。 */
const cliEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/memory.mjs');
function libraryValid(projectRoot) {
  const out = execFileSync(process.execPath, [cliEntry, 'library-status', '--project-root', projectRoot], { encoding: 'utf8' });
  return JSON.parse(out).state === 'valid';
}
/**
 * Given：项目已经接入，用户把普通 README 改成自定义内容，并保留核心文件与 Wiki。
 * When：预检并确认两次 README 更新。
 * Then：两次计划均为 update；每次都先生成不重名备份，再覆盖为当前模板；核心文件、Wiki
 *       与旧备份内容保持不变。
 */
test('已有普通 README 更新为模板并保留唯一历史备份', () => {
  const projectRoot = freshProject('readme-update');
  const first = planSetupWithSnapshot({ projectRoot });
  assert.equal(runSetup({ projectRoot, confirmed: true, approvedPlan: first }).ok, true);

  const base = path.join(projectRoot, '.psm');
  const coreBefore = Object.fromEntries(['config.yaml', 'memory.md', 'evidence.jsonl']
    .map((name) => [name, fs.readFileSync(path.join(base, name))]));
  const wikiFile = path.join(base, 'wiki', 'keep.md');
  fs.mkdirSync(path.dirname(wikiFile), { recursive: true });
  fs.writeFileSync(wikiFile, '# 用户 Wiki\n');
  const wikiBefore = fs.readFileSync(wikiFile);

  const readme = path.join(base, 'README.md');
  const oldOne = '# 自定义说明一\n保留第一版\n';
  fs.writeFileSync(readme, oldOne);
  const planOne = planSetupWithSnapshot({ projectRoot });
  assert.equal(planOne.readme.action, 'update');
  const appliedOne = runSetup({ projectRoot, confirmed: true, approvedPlan: planOne });
  assert.equal(appliedOne.ok, true, appliedOne.errors.join('；'));
  assert.equal(fs.readFileSync(readme, 'utf8'), renderLibraryReadme());

  const backupsDir = path.join(base, 'backups');
  const backupsOne = fs.readdirSync(backupsDir).filter((name) => name.startsWith('README.md.bak-'));
  assert.equal(backupsOne.length, 1);
  assert.equal(fs.readFileSync(path.join(backupsDir, backupsOne[0]), 'utf8'), oldOne);

  const oldTwo = '# 自定义说明二\n保留第二版\n';
  fs.writeFileSync(readme, oldTwo);
  const planTwo = planSetupWithSnapshot({ projectRoot });
  assert.equal(planTwo.readme.action, 'update', '当前模板也保持显式 update 计划');
  const appliedTwo = runSetup({ projectRoot, confirmed: true, approvedPlan: planTwo });
  assert.equal(appliedTwo.ok, true, appliedTwo.errors.join('；'));
  const backupsTwo = fs.readdirSync(backupsDir).filter((name) => name.startsWith('README.md.bak-'));
  assert.equal(backupsTwo.length, 2, '重复 apply 不得复用或覆盖旧备份');
  assert.notEqual(backupsOne[0], backupsTwo.find((name) => name !== backupsOne[0]));
  assert.ok(backupsTwo.some((name) => fs.readFileSync(path.join(backupsDir, name), 'utf8') === oldOne));
  assert.ok(backupsTwo.some((name) => fs.readFileSync(path.join(backupsDir, name), 'utf8') === oldTwo));

  for (const [name, content] of Object.entries(coreBefore)) {
    assert.deepEqual(fs.readFileSync(path.join(base, name)), content, `${name} 必须保持不变`);
  }
  assert.deepEqual(fs.readFileSync(wikiFile), wikiBefore, 'Wiki 必须保持不变');
});

/**
 * Given：已有普通 README，备份目标名已被占用。
 * When：确认执行 README update。
 * Then：备份冲突导致执行拒绝，旧 README 和冲突文件均保持原字节，根规则不被顺带写入。
 */
test('README 备份冲突时拒绝覆盖并保留原文', () => {
  const projectRoot = freshProject('readme-backup-conflict');
  const initial = planSetupWithSnapshot({ projectRoot });
  assert.equal(runSetup({ projectRoot, confirmed: true, approvedPlan: initial }).ok, true);
  const base = path.join(projectRoot, '.psm');
  const readme = path.join(base, 'README.md');
  const original = '# 冲突前 README\n';
  const agentsBefore = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'));
  fs.writeFileSync(readme, original);
  const backups = path.join(base, 'backups');
  fs.mkdirSync(backups, { recursive: true });

  const cryptoModule = crypto;
  const oldNow = Date.now;
  const oldUuid = cryptoModule.randomUUID;
  Date.now = () => 1700000000000;
  cryptoModule.randomUUID = () => 'fixed-backup-name';
  const conflict = path.join(backups, `README.md.bak-1700000000000-${process.pid}-fixed-backup-name`);
  fs.writeFileSync(conflict, '既有备份\n');
  try {
    const plan = planSetupWithSnapshot({ projectRoot });
    const result = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((line) => /备份失败/.test(line)), result.errors.join('；'));
    assert.equal(fs.readFileSync(readme, 'utf8'), original);
    assert.equal(fs.readFileSync(conflict, 'utf8'), '既有备份\n');
    assert.deepEqual(fs.readFileSync(path.join(projectRoot, 'AGENTS.md')), agentsBefore, '失败不得顺带写根规则');
  } finally {
    Date.now = oldNow;
    cryptoModule.randomUUID = oldUuid;
  }
});

/**
 * Given：已有普通 README，但库内 backups 路径被普通文件占用。
 * When：确认执行 README update。
 * Then：备份目录写入失败，setup 拒绝覆盖，README 原文保持不变。
 */
test('README 备份写入失败时拒绝覆盖并保留原文', () => {
  const projectRoot = freshProject('readme-backup-failure');
  const initial = planSetupWithSnapshot({ projectRoot });
  assert.equal(runSetup({ projectRoot, confirmed: true, approvedPlan: initial }).ok, true);
  const base = path.join(projectRoot, '.psm');
  const readme = path.join(base, 'README.md');
  const original = '# 备份失败前 README\n';
  fs.writeFileSync(readme, original);
  fs.rmSync(path.join(base, 'backups'), { recursive: true, force: true });
  fs.writeFileSync(path.join(base, 'backups'), '占用目录的文件');

  const plan = planSetupWithSnapshot({ projectRoot });
  const result = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((line) => /备份失败/.test(line)), result.errors.join('；'));
  assert.equal(fs.readFileSync(readme, 'utf8'), original);
});

/**
 * Given：有效库的 README 路径是非普通文件（目录）。
 * When：运行 setup plan，再按计划尝试 apply。
 * Then：readme action=refuse、计划阻断，目录和项目其他文件均不变。
 */
test('非普通 README 文件拒绝覆盖', () => {
  const projectRoot = freshProject('readme-nonregular');
  const initial = planSetupWithSnapshot({ projectRoot });
  assert.equal(runSetup({ projectRoot, confirmed: true, approvedPlan: initial }).ok, true);
  const readme = path.join(projectRoot, '.psm', 'README.md');
  fs.rmSync(readme);
  fs.mkdirSync(readme);
  const before = snapshotTree(projectRoot);

  const plan = planSetupWithSnapshot({ projectRoot });
  assert.equal(plan.readme.action, 'refuse');
  assert.equal(plan.blocked, true);
  const result = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });
  assert.equal(result.ok, false);
  assert.deepEqual(snapshotTree(projectRoot), before);
});
/**
 * Given：缺库干净项目，用户按已批准计划确认接入
 * When：运行 runSetup
 * Then：按序完成——双入口验收通过、库有效、根规则含且仅含一次提示句、凭据已清除；
 *       项目根 .gitignore 保持缺席（spec §3.4 禁止 setup 增删旧暂存忽略项），库内
 *       `.psm/.gitignore` 已创建，而同环境裸 CLI init 仍写项目根 cache 屏蔽块（legacy 行为不变）；
 *       不初始化 Wiki
 * 防回归：setup 复用 legacy init 顺带改写项目根 .gitignore
 */
test('干净项目确认后完成全阶段接入且不创建 .gitignore', () => {
  const projectRoot = freshProject('apply-clean');
  // 对照组：裸 CLI init 保留 legacy 行为（写 cache 屏蔽块）
  const baselineRoot = freshProject('apply-clean-baseline');
  execFileSync(process.execPath, [cliEntry, 'init', '--project-root', baselineRoot], { encoding: 'utf8' });
  assert.ok(fs.existsSync(path.join(baselineRoot, '.gitignore')), '裸 init 的 legacy .gitignore 行为应保留');

  const plan = planSetupWithSnapshot({ projectRoot });
  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });

  assert.equal(outcome.ok, true, outcome.errors.join('；'));
  const verify = planSetup({ projectRoot });
  assert.equal(verify.library.state, 'valid');
  assert.equal(verify.rootRule.action, 'skip', '根规则已写好，重跑应跳过');
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.equal(ruleText.split(RULE_BLOCK).length - 1, 1, '标准块恰好出现一次');
  assert.equal(verify.resume.credential, null, '成功后凭据必须清除');
  assert.equal(fs.existsSync(path.join(projectRoot, '.gitignore')), false, 'setup 不得创建项目根 .gitignore');
  const libIgnore = path.join(projectRoot, '.psm', '.gitignore');
  assert.ok(fs.existsSync(libIgnore), 'setup 须在库内创建 .psm/.gitignore');
  assert.match(fs.readFileSync(libIgnore, 'utf8'), /^backups\/$/m, '库内忽略须含 backups/');
  assert.equal(fs.existsSync(path.join(projectRoot, '.wiki')) || fs.existsSync(path.join(projectRoot, 'wiki')), false, '不初始化 Wiki');
});

/**
 * Given：根 AGENTS.md 只有无关规则（appendable），用户按已批准计划确认接入
 * When：运行 runSetup
 * Then：原有内容逐字节保留在文件头部，标准块追加在末尾且恰好出现一次；重跑预检为 skip
 * 防回归：追加改写原有规则、块插到文件中间，或重跑重复追加
 */
test('无关规则的根文件确认后在末尾追加标准块且原文保留', () => {
  const projectRoot = freshProject('apply-append');
  const original = '# 项目\n- 用 TypeScript\n';
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), original);

  const plan = planSetupWithSnapshot({ projectRoot });
  assert.equal(plan.rootRule.action, 'append');
  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });

  assert.equal(outcome.ok, true, outcome.errors.join('；'));
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.ok(ruleText.startsWith(original), '原有规则逐字节保留在文件头部');
  assert.equal(ruleText.split(RULE_BLOCK).length - 1, 1, '标准块恰好出现一次');
  assert.ok(ruleText.trimEnd().endsWith('</psm>'), '标准块追加在文件末尾');
  assert.equal(planSetup({ projectRoot }).rootRule.action, 'skip', '重跑不重复追加');
});

/**
 * Given：项目已有用户自己的 .gitignore（不含旧暂存条目）
 * When：按已批准计划确认接入
 * Then：接入完成后 .gitignore 字节与接入前完全一致
 * 防回归：setup 在既有 .gitignore 上追加或重写暂存屏蔽块
 */
test('既有 .gitignore 的字节在接入后保持不变', () => {
  const projectRoot = freshProject('apply-gitkeep');
  const gitignorePath = path.join(projectRoot, '.gitignore');
  const original = 'node_modules/\ndist/\n';
  fs.writeFileSync(gitignorePath, original);

  const plan = planSetupWithSnapshot({ projectRoot });
  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });

  assert.equal(outcome.ok, true, outcome.errors.join('；'));
  assert.equal(fs.readFileSync(gitignorePath, 'utf8'), original, '.gitignore 字节必须原样');
});

/**
 * Given：项目已接入，用户自行改写了 `.psm/.gitignore`
 * When：运行预检并以批准计划执行 runSetup
 * Then：libraryIgnore.action=skip，已有文件逐字节保留（不追加、不覆盖）
 * 背景：库内忽略文件已有内容归用户所有，重跑 setup 不得改写
 */
test('已有库内 .gitignore 时 setup 跳过并保留原字节', () => {
  const projectRoot = freshProject('lib-gitignore-keep');
  const first = planSetupWithSnapshot({ projectRoot });
  assert.equal(runSetup({ projectRoot, confirmed: true, approvedPlan: first }).ok, true);
  const ignoreFile = path.join(projectRoot, '.psm', '.gitignore');
  const custom = 'backups/\n# 用户自定义\n*.tmp\n';
  fs.writeFileSync(ignoreFile, custom);

  const plan = planSetupWithSnapshot({ projectRoot });
  assert.equal(plan.libraryIgnore.action, 'skip');
  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });

  assert.equal(outcome.ok, true, outcome.errors.join('；'));
  assert.equal(fs.readFileSync(ignoreFile, 'utf8'), custom, '已有库内 .gitignore 必须原样保留');
});

/**
 * Given：库内 `.psm/.gitignore` 被换成指向项目外文件的符号链接
 * When：运行预检与确认执行
 * Then：libraryIgnore.action=refuse、计划阻断、执行零写入，外部目标文件不被改写
 * 背景：库内忽略文件不得沿链接写到项目外（物理包含性）
 */
test('库内 .gitignore 为项目外链接时预检阻断且不跟随写入', () => {
  const projectRoot = freshProject('lib-gitignore-link');
  const first = planSetupWithSnapshot({ projectRoot });
  assert.equal(runSetup({ projectRoot, confirmed: true, approvedPlan: first }).ok, true);
  const outside = path.join(projectRoot, '..', 'outside-gitignore.txt');
  fs.writeFileSync(outside, '外部文件\n');
  const ignoreFile = path.join(projectRoot, '.psm', '.gitignore');
  fs.rmSync(ignoreFile);
  fs.symlinkSync(outside, ignoreFile, 'file');
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot });
  assert.equal(plan.libraryIgnore.action, 'refuse');
  assert.equal(plan.blocked, true, '库内 .gitignore 非常规必须阻断');

  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: planSetupWithSnapshot({ projectRoot }) });
  assert.equal(outcome.ok, false);
  assert.equal(fs.readFileSync(outside, 'utf8'), '外部文件\n', '外部目标不得被改写');
  assert.deepEqual(snapshotTree(projectRoot), before, '阻断时零写入');
});

/**
 * Given：全新项目
 * When：裸 CLI init，再改写 `.psm/.gitignore` 后重复 init
 * Then：首次 init 创建标准库内 .gitignore（含 backups/、锁与 cache），项目根仍写 legacy 屏蔽块；
 *       重复 init 不覆盖已有库内 .gitignore；init --dry-run 的 targets 含 .gitignore
 * 背景：init 是库内 .gitignore 的创建入口之一（含 setup 通道），必须幂等且可被凭据校验
 */
test('init 创建库内 .gitignore 且不覆盖已有内容', () => {
  const root = freshProject('init-lib-ignore');
  const dry = JSON.parse(execFileSync(process.execPath, [cliEntry, 'init', '--dry-run', '--project-root', root], { encoding: 'utf8' }));
  assert.ok(dry.targets.some((t) => t.path === '.gitignore'), 'dry-run targets 须包含 .gitignore');

  execFileSync(process.execPath, [cliEntry, 'init', '--project-root', root], { encoding: 'utf8' });
  const ignoreFile = path.join(root, '.psm', '.gitignore');
  const content = fs.readFileSync(ignoreFile, 'utf8');
  assert.match(content, /^backups\/$/m);
  assert.match(content, /^memory\.lock$/m);
  assert.match(content, /^cache\.jsonl$/m);
  assert.ok(fs.existsSync(path.join(root, '.gitignore')), '裸 init 仍写项目根屏蔽块');

  const custom = '# 自定义\nbackups/\n';
  fs.writeFileSync(ignoreFile, custom);
  execFileSync(process.execPath, [cliEntry, 'init', '--project-root', root], { encoding: 'utf8' });
  assert.equal(fs.readFileSync(ignoreFile, 'utf8'), custom, '已有库内 .gitignore 原样保留');
});

/**
 * Given：用户拒绝（confirmed: false）
 * When：运行 runSetup
 * Then：零写入——项目树与调用前完全一致
 * 防回归：拒绝路径的任何隐性写入（spec「拒绝后现场不变」）
 */
test('拒绝确认时全流程零写入', () => {
  const projectRoot = freshProject('apply-refused');
  const before = snapshotTree(projectRoot);

  const outcome = runSetup({ projectRoot, confirmed: false });

  assert.equal(outcome.ok, false);
  assert.deepEqual(snapshotTree(projectRoot), before, '拒绝后现场必须原样');
  assert.deepEqual(outcome.applied, [], '拒绝时不得有任何已执行动作');
});

/**
 * Given：项目含用户自行安装的 `.claude/skills/ea` 入口（原生接入不碰它），
 *     注入 failAt=init（建库前中断），随后用户确认重跑
 * When：第一次 runSetup 中断，第二次 runSetup
 * Then：中断后现场保留凭据（不回滚）；用户自装入口字节不动（PSM 不安装/卸载/改写
 *     其他技能）；重跑凭据核对通过，只补库与根规则；完成后凭据清除
 * 防回归：恢复误判为不同一次接入而拒绝补缺，或重复追加指令（spec §3 步骤 2–3）
 */
test('init 阶段中断后重跑只补缺且不动用户自装技能', () => {
  const projectRoot = freshProject('apply-resume');
  const userSkillFile = path.join(projectRoot, '.claude', 'skills', 'ea', 'SKILL.md');
  fs.mkdirSync(path.dirname(userSkillFile), { recursive: true });
  fs.writeFileSync(userSkillFile, '# 用户自装内容\n');
  const skillBefore = fs.readFileSync(userSkillFile, 'utf8');
  const shown = planSetupWithSnapshot({ projectRoot });

  const first = runSetup({ projectRoot, confirmed: true, approvedPlan: shown, failAt: 'init' });
  assert.equal(first.ok, false, '注入中断应失败');
  assert.equal(fs.readFileSync(userSkillFile, 'utf8'), skillBefore, '中断路径不得触碰用户自装技能');
  assert.ok(fs.existsSync(path.join(projectRoot, '.psm', 'setup-resume.json')), '中断保留凭据');
  const resumeShown = planSetupWithSnapshot({ projectRoot });
  assert.equal(resumeShown.resume.credential.stage, 'awaiting-library');

  const second = runSetup({ projectRoot, confirmed: true, approvedPlan: resumeShown });

  assert.equal(second.ok, true, second.errors.join('；'));
  assert.ok(libraryValid(projectRoot), '恢复后库应有效');
  assert.equal(fs.readFileSync(userSkillFile, 'utf8'), skillBefore, '恢复全程不得触碰用户自装技能');
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.equal(ruleText.split(RULE_BLOCK).length - 1, 1, '恢复不重复追加标准块');
  const final = planSetup({ projectRoot });
  assert.equal(final.resume.credential, null, '恢复成功后清除凭据');
});

/**
 * Given：注入 failAt=root-rule（库已建好、规则写前中断），随后重跑
 * When：第二次 runSetup
 * Then：只补根规则这一缺项，库与双入口不动；完成后凭据清除
 * 防回归：规则写失败丢库，或重跑重建整库
 */
test('根规则阶段中断后重跑只补规则', () => {
  const projectRoot = freshProject('apply-rule-resume');
  const shown = planSetupWithSnapshot({ projectRoot });

  const first = runSetup({ projectRoot, confirmed: true, approvedPlan: shown, failAt: 'root-rule' });
  assert.equal(first.ok, false);
  assert.ok(libraryValid(projectRoot), '规则失败必须保留完整库');
  assert.ok(fs.existsSync(path.join(projectRoot, '.psm', 'setup-resume.json')), '保留凭据供恢复');

  const resumeShown = planSetupWithSnapshot({ projectRoot });
  const second = runSetup({ projectRoot, confirmed: true, approvedPlan: resumeShown });

  assert.equal(second.ok, true, second.errors.join('；'));
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.ok(ruleText.includes(RULE_BLOCK), '标准块已写入');
  assert.ok(libraryValid(projectRoot), '重跑不重建库');
  const final = planSetup({ projectRoot });
  assert.equal(final.resume.credential, null);
});

/**
 * Given：库目录槽位被指向项目外的目录联接占用，双入口与根规则缺席
 * When：预检与按计划执行
 * Then：预检把 library.action 压为 diagnose-only 并整体 blocked；执行零写入，
 *       联接指向的外部目录保持原样——路径形态合法不代表物理在项目内
 * 防回归：junction 逃逸把库写到项目外（spec 写入仅限项目内）
 */
test('库目录为项目外联接时预检阻断且零写入', () => {
  const projectRoot = freshProject('junction-lib');
  const outside = path.join(temp(), 'outside-lib-target');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(projectRoot, '.psm'), 'junction');
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot });
  assert.equal(plan.blocked, true, '项目外联接必须阻断接入');
  assert.equal(plan.library.action, 'diagnose-only');

  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });
  assert.equal(outcome.ok, false);
  assert.deepEqual(outcome.applied, [], '阻断时不得有任何已执行动作');
  assert.deepEqual(snapshotTree(projectRoot), before, '项目树原样');
  assert.deepEqual(fs.readdirSync(outside), [], '联接指向的外部目录不得被写入');
});

/**
 * Given：根 AGENTS.md 被指向项目外文件的联接占用
 * When：预检与按计划执行
 * Then：预检 blocked（confirm 之外的逃逸同样拦截）；执行零写入，
 *       外部目标文件内容保持原样
 * 防回归：根规则写入沿联接落到项目外文件
 */
test('根规则为项目外联接时预检阻断且零写入', () => {
  const projectRoot = freshProject('junction-rule');
  const outsideDir = path.join(temp(), 'outside-rule-target');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'AGENTS.md');
  fs.writeFileSync(outsideFile, '# 外部文件\n');
  fs.symlinkSync(outsideFile, path.join(projectRoot, 'AGENTS.md'), 'file');
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot });
  assert.equal(plan.blocked, true, '根规则联接逃逸必须阻断');
  assert.equal(plan.rootRule.state, 'conflict');

  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: plan });
  assert.equal(outcome.ok, false);
  assert.deepEqual(snapshotTree(projectRoot), before, '项目树原样');
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), '# 外部文件\n', '外部目标不得被改写');
});

/**
 * Given：init 阶段中断后，凭据里的核心文件被改写（字节与预期摘要不符）
 * When：runSetup 恢复
 * Then：拒绝补写并报告摘要不符，现场原样——凭据必须记预期摘要，
 *       已有内容按字节核对，名字对得上不等于内容对得上
 * 防回归：凭据只记文件名，被篡改的半成品按预期进度放行
 */
test('既有文件字节与凭据摘要不符时恢复只诊断', () => {
  const projectRoot = freshProject('resume-drift');
  const shown = planSetupWithSnapshot({ projectRoot });
  const first = runSetup({ projectRoot, confirmed: true, approvedPlan: shown, failAt: 'init' });
  assert.equal(first.ok, false);
  // init 前中断：库目录里只有凭据。手动放入一份「字节与确定性初始化器不符」的
  // config.yaml 半成品，模拟中断后内容被换过。
  const configPath = path.join(projectRoot, '.psm', 'config.yaml');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, 'version: 1\nauto_load: false\n# 被改动的半成品\n');
  const before = snapshotTree(projectRoot);

  const resumeShown = planSetupWithSnapshot({ projectRoot });
  const second = runSetup({ projectRoot, confirmed: true, approvedPlan: resumeShown });

  assert.equal(second.ok, false, '摘要不符必须停下');
  assert.ok(second.errors.some((e) => /摘要|不符/.test(e)), `应报告摘要不符：${second.errors.join('；')}`);
  assert.deepEqual(snapshotTree(projectRoot), before, '只诊断，不写任何文件');
  assert.ok(!libraryValid(projectRoot), '不得补齐为有效库');
});

/**
 * Given：init 阶段中断后，有人往库目录塞入凭据 targets 之外的路径
 * When：runSetup 恢复
 * Then：拒绝并点名该路径——targets 之外的一律视为不明内容
 * 防回归：恢复只盯 targets 内文件，忽略旁边新增的未知条目
 */
test('凭据 targets 外新增路径时恢复只诊断', () => {
  const projectRoot = freshProject('resume-extra');
  const shown = planSetupWithSnapshot({ projectRoot });
  const first = runSetup({ projectRoot, confirmed: true, approvedPlan: shown, failAt: 'init' });
  assert.equal(first.ok, false);
  fs.writeFileSync(path.join(projectRoot, '.psm', 'stray.txt'), '旁置文件');
  const before = snapshotTree(projectRoot);

  const resumeShown = planSetupWithSnapshot({ projectRoot });
  const second = runSetup({ projectRoot, confirmed: true, approvedPlan: resumeShown });

  assert.equal(second.ok, false);
  assert.ok(second.errors.some((e) => /stray\.txt/.test(e)), `应点名不明路径：${second.errors.join('；')}`);
  assert.deepEqual(snapshotTree(projectRoot), before);
});

/**
 * Given：用户批准的是旧预检计划，批准后根 AGENTS.md 被改写（新增一条规则）
 * When：拿旧计划执行 runSetup
 * Then：拒绝执行并报「与展示差异不符」；新增规则不被顺带追加到批准内容里
 *       ——分类仍是 append 也要拒，绑定的是文件内容不是动作分类
 * 防回归：批准后现场漂移仍按旧差异写入（批准绑定失效）
 */
test('批准后根规则被改写时执行拒绝绑定失配', () => {
  const projectRoot = freshProject('approve-drift');
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), '# 项目\n- 用 TypeScript\n');
  const shown = planSetupWithSnapshot({ projectRoot });
  assert.equal(shown.rootRule.action, 'append');

  fs.appendFileSync(path.join(projectRoot, 'AGENTS.md'), '- 新增的规则\n');

  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: shown });

  assert.equal(outcome.ok, false, '现场与展示差异不符必须拒绝');
  assert.ok(outcome.errors.some((e) => /展示|不符|漂移|不一致/.test(e)), `应报绑定失配：${outcome.errors.join('；')}`);
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.ok(!ruleText.includes(RULE_BLOCK), '未批准的改写不得触发写入');
});

/**
 * Given：项目已有用户自行安装的 `.claude/skills/ea` 实体目录
 *     （PSM 随包快照已随工单 13 移除，不再产生 entry-migration 冲突）
 * When：预检与按计划执行
 * Then：预检不产出任何安装冲突、计划不被阻断；执行零写入，
 *       用户自装目录字节原样——其他技能入口冲突不阻塞 PSM，也不被 PSM 改写
 * 防回归：把用户自行安装的技能当成安装冲突阻塞接入，或对其做迁移改写（spec §0.1）
 */
test('用户自装 ea 入口不阻塞接入且保持原样', () => {
  const projectRoot = freshProject('user-ea');
  const claudeSkill = path.join(projectRoot, '.claude', 'skills', 'ea');
  fs.mkdirSync(claudeSkill, { recursive: true });
  fs.writeFileSync(path.join(claudeSkill, 'SKILL.md'), '# 用户自装的 ea\n自有内容保持原样\n');

  const shown = planSetupWithSnapshot({ projectRoot });
  assert.equal(shown.blocked, false, '用户自装技能不阻塞 PSM 接入');

  const outcome = runSetup({ projectRoot, confirmed: true, approvedPlan: shown });
  assert.equal(outcome.ok, true, outcome.errors.join('；'));
  assert.equal(
    fs.readFileSync(path.join(claudeSkill, 'SKILL.md'), 'utf8'),
    '# 用户自装的 ea\n自有内容保持原样\n',
    '用户自装技能字节原样',
  );
});

/**
 * Given：库目录里只有凭据声称之外的未知半成品（一条不明记录残件）
 * When：runSetup 恢复
 * Then：拒绝补写、报告不匹配，现场原样——未知半成品只诊断，不用空文件顶替可能丢失的历史
 * 防回归：恢复用空白库掩盖未知内容（spec §3 步骤 2「无凭据或不匹配时只诊断」）
 */
test('现场含凭据外未知内容时恢复只诊断不补写', () => {
  const projectRoot = freshProject('resume-unknown');
  const shown = planSetupWithSnapshot({ projectRoot });
  const first = runSetup({ projectRoot, confirmed: true, approvedPlan: shown, failAt: 'init' });
  assert.equal(first.ok, false);
  // 中断后有人在库目录里放了一个凭据未记录的文件
  fs.writeFileSync(path.join(projectRoot, '.psm', 'mystery.md'), '来路不明的半成品');
  const before = snapshotTree(projectRoot);

  const resumeShown = planSetupWithSnapshot({ projectRoot });
  const second = runSetup({ projectRoot, confirmed: true, approvedPlan: resumeShown });

  assert.equal(second.ok, false, '不明内容必须停下');
  assert.ok(second.errors.some((e) => /不明|不匹配|mystery/.test(e)), `应报告不匹配：${second.errors.join('；')}`);
  assert.deepEqual(snapshotTree(projectRoot), before, '只诊断，不写任何文件');
  assert.equal(fs.existsSync(path.join(projectRoot, '.psm', 'memory.md')), false, '不得补写正文');
});
