# 显式接入（`/psm --setup`）执行参考

面向宿主接入者的执行细节：预检、执行、恢复三段各自读什么、写什么、停在哪儿。入口分流与注入点见 [SKILL.md](../SKILL.md) 的 Host adapter 段。

原生接入（spec §0.1）：PSM 不安装、查找、加载或调用任何其他技能；接入只做「建库验证 → 补缺库内说明 → 写根规则」，不存在技能安装或验收步骤。其他技能入口（用户自行安装）即使存在也不阻塞 PSM，其字节与链接目标保持原样。

## 根规则注入模板

写入根 `AGENTS.md` 的 `<psm>…</psm>` 块不是硬编码常量，而是取自 [assets/psm-inject-tpl.md](../assets/psm-inject-tpl.md)：

- **只注入标签块**：仅提取模板中第一个独占成行的 `<psm>` 到 `</psm>`（`^<psm>$` … `^</psm>$`）；块外的 Markdown 说明不会写入，行内示例（反引号中的标签写法）不会被误认。
- **编辑方式**：直接改标签块内部文字即可，开闭标签各占一行；块内文字逐字进入 `RULE_BLOCK`，改动后已接入项目重跑 `--setup` 会按旧版标签块走「展示差异、确认才替换」的迁移流程。
- **`[[var]]` 占位**：块内占位在渲染时由变量表替换（`scripts/inject-template.mjs` 的 `loadInjectTemplate(file, vars)`）；当前没有内置变量。出现未定义变量或未闭合占位即报错并阻断接入。
- **异常与归一化**：读取时去 BOM、CRLF→LF、去末尾空白；缺完整标签块、模板不可读、存在未定义变量时，`setup-preflight.mjs` 模块加载即抛错，接入整体阻断、零写入。
- **运行时产物**：`runtime-dist/psm-cli.js` 不打包 `setup-preflight.mjs` / `inject-template.mjs`，改模板后无需重建运行时，也不需要同步其它常量。

## CLI 入口（高效路径）

Agent 直接使用 `scripts/setup.mjs`，不要读源码或写临时脚本：

```text
node <skill-path>/scripts/setup.mjs plan --project-root <项目根>
node <skill-path>/scripts/setup.mjs apply --project-root <项目根> --plan-id <planId>
```

- `plan`：只读预检，零写入；输出库/库内忽略/根规则/README 动作、差异预览、`blocked`、待写入动作与 `planId`。全部动作都是 `reuse` / `skip` 时直接报告「已接入，无需写入」，流程结束，不调用 `apply`。
- `apply`：必须带用户确认时看到的 `planId`。执行前重出预检并计算当前 `planId`；与传入值不一致即拒绝（现场漂移不沿用旧批准，零写入）。待写入动作为空时直接报告无需写入；否则按当前快照执行 `runSetup({ confirmed: true, approvedPlan })`。
- `--help` 输出用法；`--json` 输出机器可读结果。批准计划始终由 `planSetupWithSnapshot` 生成（含 `rootRule.contentAtPlan`）；`runSetup` 在 `confirmed: true` 时拒绝缺失该快照的计划。
- 预检判定 `blocked`（且非可确认的 legacy 根规则 replace）时退出码 2，接入停止、零写入。

## 顺序与失败边界

接入按固定顺序推进，每段有明确完成判据；失败保留已成功部分并报告缺项，重跑复核现场只补缺。

| 段 | 动作 | 完成判据 | 失败边界 |
|---|---|---|---|
| 1. 建库 | CLI `init` + `library-status` 复验 | `state === 'valid'` | 写凭据在 init 之前；库失败不写根规则 |
| 1b. 库内忽略 | 补缺 `.psm/.gitignore`（忽略 `backups/`、`cache.jsonl` 与三个锁文件） | 缺失才创建；已有普通文件原样保留；非常规文件阻断 | 不触碰项目根 `.gitignore` |
| 2. 说明 | 缺失时创建所选库的 `README.md`；已有普通文件先备份到 `.psm/backups/README.md.bak-<时间戳>`，再更新为当前模板 | 缺失创建；已有普通文件更新且保留唯一旧备份；备份失败拒绝覆盖；非普通文件拒绝 | 不创建 Wiki；旧备份不删除 |
| 3. 规则 | 写根 `AGENTS.md` 的 `<psm>` 标签块 | 文件含且仅含一次标准块 | 库和说明保持原样 |

以上三段完成并验证库有效后，接入结束；使用随 Skill 安装的 CLI 即可召回。

## 预检 `planSetup`（只读，零写入）

`scripts/setup-preflight.mjs`。核对三项并返回 `{ library, rootRule, resume, blocked }`：

- **库状态**：经 `library-status` 只读探测；缺库计划 `init`，有效库复用，半初始化仅当凭据核对通过（同一次接入中断、目录无凭据之外的不明内容）计划 `resume` 补缺，否则与损坏库同为 `diagnose-only`。
- **根规则**：缺失计划 `create`；只有无关规则计划原样追加标签块 `append`；已含逐字完整的标准块计划 `skip`（重跑不重复追加）；含旧版单行提示句或旧名整段规则计划 `replace`（展示差异，确认才换成标准块）；提到 PSM 相关词但没有逐字完整的标准块（含块被改动过）视为冲突，`confirm` 并整体 `blocked`——确认前不写任何文件，拒绝则两边均不改。
- **库内 `.gitignore`**（5.1.2）：缺失计划 `create`，已有普通文件计划 `skip`（不追加、不覆盖），非常规文件（链接等）计划 `refuse` 并阻断接入。
- **说明**：`readme` 展示将补缺、保留或拒绝覆盖；只有确认后才补普通库内的缺项。
- **凭据**：所选库的 `setup-resume.json` 只记实际目录身份、拟创建文件与逐文件 SHA-256 预期摘要（经 `init --dry-run`），不存任务内容或授权。
- **旧候选报告（工单10，spec §6.1）**：旧 `cache.jsonl` 与正式库可确认相互独立时，计划带 `legacyCandidates`（`independent`、`count`、`file`）——报告未审 pending 数量和位置；不以清空为接入条件，不自动召回、批准、删除或改写旧候选，不迁移数据目录。cache 损坏或正式库不可读时只报位置（`independent`/`count` 为 null，不猜），不作为阻断条件。
- **根规则旧句替换**：`/psm --setup` 只对根 `AGENTS.md` 展示旧时代规则句的替换差异，确认才改；旧版单行提示句与旧名整段规则都替换为同一个标准标签块。4.0.0 起不再扫描项目里的其他文件找旧名引用——那会递归读每个文本文件，是接入耗时的主要来源。

`blocked === true` 时接入停止，不做任何写入。

## 执行 `runSetup`（确认后）

`scripts/setup-runner.mjs`。`confirmed` 非 `true` 时零写入，只报「未确认」；`confirmed: true` 须携带预检返回的计划作 `approvedPlan`，执行前重出预检逐项核对（根规则内容逐字节、实际库目录身份、库动作、库内 `.gitignore` 计划、说明文件计划、包含性），失配即拒。选址变化时须重新预览，不把批准转到另一库。执行段的写入面仅限：必要库文件（经 CLI `init --no-gitignore`，含库内 `.gitignore`；不增删项目根 `.gitignore`）、批准的库内说明、临时凭据、根 `AGENTS.md` 标签块。不写其他技能入口、不写全局目录、不部署运行时、不创建 Wiki 目录或索引。

- 凭据在 init 前落盘（独占写，已存在不覆盖），成功后清除；重跑不重复。
- 根规则写前复核现场与计划仍一致（计划为 `create` 而文件已出现、计划为 `append` 而文件已消失均拒绝）；规则写失败保留完整库。
- `failAt` 注入（`init` / `root-rule`）供测试模拟中断，保留已成功部分。

## 恢复

重跑时核对凭据：`stage` 为 `awaiting-library`，实际库目录身份未变，targets 与本次计划一致，逐文件 SHA-256 摘要与现场字节一致，且库中没有凭据、计划文件和可选说明之外的不明内容。全部符合才从同一次中断续建，只补缺项。凭据缺失、版本不符、阶段不符、目标不一致、摘要漂移或含不明内容时只诊断——不用空文件替代可能丢失的历史，不补写或重置。

## 测试

```bash
node --test skills/psm/tests/setup-flow.test.mjs skills/psm/tests/setup-native.test.mjs
```

用例覆盖：预检零写入、规则冲突阻断、标准块逐字幂等、旧单行句与旧名整段替换、半初始化只诊断、全阶段接入（不创建项目根 `.gitignore`/Wiki，库内 `.gitignore` 缺失创建/已有保留/非常规阻断）、存量库补写、拒绝零写入、两处中断恢复（用户自装技能全程不动）、不明内容拒补、原生预检不依赖随包快照。
