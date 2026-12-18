import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { planSetup } from '../scripts/setup-preflight.mjs';
import { runSetup, planSetupWithSnapshot } from '../scripts/setup-runner.mjs';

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
const snapshotRoot = path.join(skillRoot, 'snapshot', 'chief-of-staff');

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
 * Given：项目缺库（目录不存在）、无双入口、无根规则
 * When：运行只读预检 planSetup
 * Then：返回计划——双入口动作 create-body/create-entry、库状态 missing、根规则 create、
 *       resume 无凭据、计划未被阻断；且项目树前后完全一致（零写入、零凭据落盘）
 * 防回归：预检阶段偷跑安装或建库（spec §3「确认前不写任何文件」）
 */
test('缺库项目的只读预检返回计划且零写入', () => {
  const projectRoot = freshProject('absent');
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot, snapshotRoot });

  const after = snapshotTree(projectRoot);
  assert.deepEqual(after, before, '预检不得写入任何文件（含临时接入凭据）');

  assert.equal(plan.blocked, false, '合法随包快照不应阻断计划');
  assert.equal(plan.library.state, 'missing');
  assert.equal(plan.library.action, 'init', '缺库时计划只补 init');
  assert.deepEqual(
    plan.install.actions.map((a) => a.kind).sort(),
    ['create-body', 'create-entry'],
    '双入口首次安装应为新建本体与入口',
  );
  assert.equal(plan.install.conflicts.length, 0, '干净项目不应有冲突');
  assert.equal(plan.rootRule.action, 'create', '根 AGENTS.md 不存在时计划创建');
  assert.equal(plan.resume.credential, null, '预检阶段不落任何凭据');
  assert.ok(Array.isArray(plan.order) && plan.order.length >= 3, '计划应给出接入顺序');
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

  const plan = planSetup({ projectRoot, snapshotRoot });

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

  const plan = planSetup({ projectRoot, snapshotRoot });

  assert.equal(plan.rootRule.state, 'appendable');
  assert.equal(plan.rootRule.action, 'append');
  assert.equal(plan.rootRule.conflict, false);
  assert.equal(plan.blocked, false);
});

/**
 * Given：已含等价标准提示句
 * When：运行预检
 * Then：rootRule.state=has-rule、action=skip——重跑不重复追加指令
 * 防回归：连续重跑向根规则重复追加同一句（spec「接入不因重跑重复追加指令」）
 */
test('等价提示句已存在时计划跳过根规则写入', () => {
  const projectRoot = freshProject('rule-equivalent');
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), `# 规则\n${'开始非简单任务时，使用 `psm` 读取相关项目经验，按需查阅关联 Wiki；任务结束时，检查是否有值得保留的新结论。'}\n`);

  const plan = planSetup({ projectRoot, snapshotRoot });

  assert.equal(plan.rootRule.state, 'has-rule');
  assert.equal(plan.rootRule.action, 'skip');
  assert.equal(plan.rootRule.equivalent, true);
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
  fs.mkdirSync(path.join(projectRoot, '.project-self-memory'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, '.project-self-memory', 'config.yaml'), 'version: 1\nauto_load: true\nauto_save: true\nauto_rate: true\n');
  fs.writeFileSync(path.join(projectRoot, '.project-self-memory', 'memory.md'), '<!-- <psm-store version="1" next_id="0001" group_dimension="" /> -->\n');
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot, snapshotRoot });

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
 * Given：缺库干净项目，用户按已批准计划确认接入
 * When：运行 runSetup
 * Then：按序完成——双入口验收通过、库有效、根规则含且仅含一次提示句、凭据已清除；
 *       .gitignore 保持缺席（spec §3.4 禁止 setup 增删旧暂存忽略项），而同环境裸
 *       CLI init 仍写 cache 屏蔽块（legacy 行为不变）；不初始化 Wiki
 * 防回归：setup 复用 legacy init 顺带改写 .gitignore
 */
test('干净项目确认后完成全阶段接入且不创建 .gitignore', () => {
  const projectRoot = freshProject('apply-clean');
  // 对照组：裸 CLI init 保留 legacy 行为（写 cache 屏蔽块）
  const baselineRoot = freshProject('apply-clean-baseline');
  execFileSync(process.execPath, [cliEntry, 'init', '--project-root', baselineRoot], { encoding: 'utf8' });
  assert.ok(fs.existsSync(path.join(baselineRoot, '.gitignore')), '裸 init 的 legacy .gitignore 行为应保留');

  const plan = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const outcome = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: plan });

  assert.equal(outcome.ok, true, outcome.errors.join('；'));
  const verify = planSetup({ projectRoot, snapshotRoot });
  assert.equal(verify.library.state, 'valid');
  assert.equal(verify.rootRule.action, 'skip', '根规则已写好，重跑应跳过');
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.equal(ruleText.split('开始非简单任务时').length - 1, 1, '提示句恰好出现一次');
  assert.equal(verify.resume.credential, null, '成功后凭据必须清除');
  assert.equal(fs.existsSync(path.join(projectRoot, '.gitignore')), false, 'setup 不得创建 .gitignore');
  assert.equal(fs.existsSync(path.join(projectRoot, '.wiki')) || fs.existsSync(path.join(projectRoot, 'wiki')), false, '不初始化 Wiki');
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

  const plan = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const outcome = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: plan });

  assert.equal(outcome.ok, true, outcome.errors.join('；'));
  assert.equal(fs.readFileSync(gitignorePath, 'utf8'), original, '.gitignore 字节必须原样');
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

  const outcome = runSetup({ projectRoot, snapshotRoot, confirmed: false });

  assert.equal(outcome.ok, false);
  assert.deepEqual(snapshotTree(projectRoot), before, '拒绝后现场必须原样');
  assert.deepEqual(outcome.applied, [], '拒绝时不得有任何已执行动作');
});

/**
 * Given：注入 failAt=init（安装已成功、建库前中断），随后用户确认重跑
 * When：第一次 runSetup 中断，第二次 runSetup
 * Then：中断后现场保留已装好的双入口与凭据（不回滚、不重复装）；
 *       重跑凭据核对通过，只补库与根规则，双入口保持复用；完成后凭据清除
 * 防回归：恢复误判为不同一次接入而拒绝补缺，或重复安装/追加指令
 */
test('init 阶段中断后重跑只补缺且双入口复用', () => {
  const projectRoot = freshProject('apply-resume');
  const shown = planSetupWithSnapshot({ projectRoot, snapshotRoot });

  const first = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: shown, failAt: 'init' });
  assert.equal(first.ok, false, '注入中断应失败');
  assert.ok(fs.existsSync(path.join(projectRoot, '.agents', 'skills', 'chief-of-staff', 'SKILL.md')), '中断保留已装本体');
  assert.ok(fs.existsSync(path.join(projectRoot, '.project-self-memory', 'setup-resume.json')), '中断保留凭据');
  const resumeShown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  assert.equal(resumeShown.resume.credential.stage, 'awaiting-library');
  assert.deepEqual(resumeShown.install.actions, [], '重跑预检判定双入口已完整、无需动作');

  const second = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: resumeShown });

  assert.equal(second.ok, true, second.errors.join('；'));
  assert.ok(libraryValid(projectRoot), '恢复后库应有效');
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.equal(ruleText.split('开始非简单任务时').length - 1, 1, '恢复不重复追加提示句');
  const final = planSetup({ projectRoot, snapshotRoot });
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
  const shown = planSetupWithSnapshot({ projectRoot, snapshotRoot });

  const first = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: shown, failAt: 'root-rule' });
  assert.equal(first.ok, false);
  assert.ok(libraryValid(projectRoot), '规则失败必须保留完整库');
  assert.ok(fs.existsSync(path.join(projectRoot, '.project-self-memory', 'setup-resume.json')), '保留凭据供恢复');

  const resumeShown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const second = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: resumeShown });

  assert.equal(second.ok, true, second.errors.join('；'));
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.match(ruleText, /开始非简单任务时/);
  assert.ok(libraryValid(projectRoot), '重跑不重建库');
  const final = planSetup({ projectRoot, snapshotRoot });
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
  fs.symlinkSync(outside, path.join(projectRoot, '.project-self-memory'), 'junction');
  const before = snapshotTree(projectRoot);

  const plan = planSetup({ projectRoot, snapshotRoot });
  assert.equal(plan.blocked, true, '项目外联接必须阻断接入');
  assert.equal(plan.library.action, 'diagnose-only');

  const outcome = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: plan });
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

  const plan = planSetup({ projectRoot, snapshotRoot });
  assert.equal(plan.blocked, true, '根规则联接逃逸必须阻断');
  assert.equal(plan.rootRule.state, 'conflict');

  const outcome = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: plan });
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
  const shown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const first = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: shown, failAt: 'init' });
  assert.equal(first.ok, false);
  // init 前中断：库目录里只有凭据。手动放入一份「字节与确定性初始化器不符」的
  // config.yaml 半成品，模拟中断后内容被换过。
  const configPath = path.join(projectRoot, '.project-self-memory', 'config.yaml');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, 'version: 1\nauto_load: false\n# 被改动的半成品\n');
  const before = snapshotTree(projectRoot);

  const resumeShown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const second = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: resumeShown });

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
  const shown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const first = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: shown, failAt: 'init' });
  assert.equal(first.ok, false);
  fs.writeFileSync(path.join(projectRoot, '.project-self-memory', 'stray.txt'), '旁置文件');
  const before = snapshotTree(projectRoot);

  const resumeShown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const second = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: resumeShown });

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
  const shown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  assert.equal(shown.rootRule.action, 'append');

  fs.appendFileSync(path.join(projectRoot, 'AGENTS.md'), '- 新增的规则\n');

  const outcome = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: shown });

  assert.equal(outcome.ok, false, '现场与展示差异不符必须拒绝');
  assert.ok(outcome.errors.some((e) => /展示|不符|漂移|不一致/.test(e)), `应报绑定失配：${outcome.errors.join('；')}`);
  const ruleText = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
  assert.ok(!ruleText.includes('开始非简单任务时'), '未批准的改写不得触发写入');
});

/**
 * Given：现场有 entry-migration 冲突（仅 .claude 实体目录），批准计划未含该决策
 * When：无决策执行
 * Then：拒绝并要求显式决策；.claude 目录原样、不建 .agents 本体
 *       ——blocked 路径不得静默放行迁移
 * 防回归：冲突未决时执行器用空 decisions 闯关
 */
test('迁移冲突未显式决策时执行拒绝且零写入', () => {
  const projectRoot = freshProject('approve-migration');
  const claudeSkill = path.join(projectRoot, '.claude', 'skills', 'chief-of-staff');
  fs.mkdirSync(claudeSkill, { recursive: true });
  for (const declared of manifestOf(snapshotRoot).files) {
    const out = path.join(claudeSkill, declared.path);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(path.join(snapshotRoot, declared.storagePath || declared.path), out);
  }
  fs.copyFileSync(
    path.join(snapshotRoot, manifestOf(snapshotRoot).license.storagePath || manifestOf(snapshotRoot).license.file),
    path.join(claudeSkill, manifestOf(snapshotRoot).license.file),
  );
  const before = snapshotTree(projectRoot);

  const shown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  assert.equal(shown.install.conflicts.length, 1);
  assert.equal(shown.install.conflicts[0].kind, 'entry-migration');

  const outcome = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: shown });

  assert.equal(outcome.ok, false, '未决冲突必须拒绝');
  assert.ok(outcome.errors.some((e) => /决策|冲突/.test(e)), `应要求显式决策：${outcome.errors.join('；')}`);
  assert.deepEqual(snapshotTree(projectRoot), before, '零写入：不迁移、不建本体');
});

/**
 * Given：与上一场景相同的迁移冲突，批准计划带 reject 决策
 * When：执行 runSetup
 * Then：整体不执行（reject 语义）；.claude 目录原样
 * 防回归：决策白名单值被忽略或静默转换
 */
test('迁移冲突显式 reject 时整体不执行', () => {
  const projectRoot = freshProject('approve-reject');
  const claudeSkill = path.join(projectRoot, '.claude', 'skills', 'chief-of-staff');
  fs.mkdirSync(claudeSkill, { recursive: true });
  const m = manifestOf(snapshotRoot);
  for (const declared of m.files) {
    const out = path.join(claudeSkill, declared.path);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(path.join(snapshotRoot, declared.storagePath || declared.path), out);
  }
  fs.copyFileSync(path.join(snapshotRoot, m.license.storagePath || m.license.file), path.join(claudeSkill, m.license.file));
  const before = snapshotTree(projectRoot);

  const shown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const outcome = runSetup({
    projectRoot, snapshotRoot, confirmed: true, approvedPlan: shown,
    decisions: { [shown.install.conflicts[0].id]: 'reject' },
  });

  assert.equal(outcome.ok, false, 'reject 是整体不执行');
  assert.deepEqual(snapshotTree(projectRoot), before, '.claude 实体目录原样');
});

/** 读随包快照清单（测试内轻量封装）。 */
function manifestOf(snapshotRootValue) {
  return JSON.parse(fs.readFileSync(path.join(snapshotRootValue, 'manifest.json'), 'utf8'));
}

/**
 * Given：库目录里只有凭据声称之外的未知半成品（一条不明记录残件）
 * When：runSetup 恢复
 * Then：拒绝补写、报告不匹配，现场原样——未知半成品只诊断，不用空文件顶替可能丢失的历史
 * 防回归：恢复用空白库掩盖未知内容（spec §3 步骤 2「无凭据或不匹配时只诊断」）
 */
test('现场含凭据外未知内容时恢复只诊断不补写', () => {
  const projectRoot = freshProject('resume-unknown');
  const shown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const first = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: shown, failAt: 'init' });
  assert.equal(first.ok, false);
  // 中断后有人在库目录里放了一个凭据未记录的文件
  fs.writeFileSync(path.join(projectRoot, '.project-self-memory', 'mystery.md'), '来路不明的半成品');
  const before = snapshotTree(projectRoot);

  const resumeShown = planSetupWithSnapshot({ projectRoot, snapshotRoot });
  const second = runSetup({ projectRoot, snapshotRoot, confirmed: true, approvedPlan: resumeShown });

  assert.equal(second.ok, false, '不明内容必须停下');
  assert.ok(second.errors.some((e) => /不明|不匹配|mystery/.test(e)), `应报告不匹配：${second.errors.join('；')}`);
  assert.deepEqual(snapshotTree(projectRoot), before, '只诊断，不写任何文件');
  assert.equal(fs.existsSync(path.join(projectRoot, '.project-self-memory', 'memory.md')), false, '不得补写正文');
});
