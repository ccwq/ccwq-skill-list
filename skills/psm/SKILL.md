---
name: psm
argument-hint: "[--setup] [-g] [-r] [-t] [-l] [--no-load <body>] [--no-save <body>] [--no-rate <body>] [--no-load-session] [--no-save-session] [--no-rate-session] [body]"
description: 维护项目级、可自进化的结论记忆，并独立提供固定根 Wiki（所选库目录下的 `wiki/`）的按需阅读；用于非简单仓库调查、诊断、实现、验证、维护或确定长期项目决策；开始时加载相关记忆，结束时用 CLI 保存已验证、可复用的事实、约束、决策和避坑。用户要求盘点经验时进入逐问 Grilling，要求整理或清理时进入 Trim。
---

# 项目自记忆

本 Skill 把项目经验保存在项目根的**所选记忆库目录**里，由 Node CLI 独占读写：已有 `.project-self-memory/` 就沿用旧库，没有旧目录才用 `.psm/`（仅显式接入时创建）；两者并存沿用旧库，旧路径异常只诊断、不静默回退。`self-memory/` 是只读 legacy 来源；不要直接编辑任一活动文件。

## 运行时定位

运行时是一个自包含单文件：`runtime-dist/psm-cli.js`，随 skill 一起安装。

定位顺序：

1. 用宿主本次加载 skill 时给出的基目录（即 `SKILL.md` 所在目录，记作 `<skill-path>`）直接定位 `<skill-path>/runtime-dist/psm-cli.js`。`<skill-path>` 与当前工作目录无关：Codex 装在 `<项目>/.agents/skills/psm/`，用户级装在 `~/.agents/skills/psm/`，Claude Code 装在 `.claude/skills/psm/`。
2. 宿主没有给出加载位置时，只查宿主已知的项目级与用户级 skill 根（如 `.agents/skills/`、`.claude/skills/` 及其用户级对应目录）。规范化后指向同一真实安装的候选去重；有多个不同的有效安装且无法确认本次加载身份时，列出候选请用户选择，不静默挑一个。
3. 已加载安装内缺少运行时文件时，报告「该安装不完整」并给出修复方向。不从文档拼装运行时、不自动下载、不改用另一版本掩盖损坏。
4. 有界查找失败后降级：本次任务不使用 PSM，如实报告「记忆未读取/未暂存」，业务任务继续。

不要在当前项目里找 `psm-cli.js`，也不要把「项目里没有 skill 目录」当成工具不可用的证据。skill 安装位置与项目记忆库位置互相独立：读取或维护某个项目的记忆不需要在那个项目里再装一份 skill。

## 入口分流

先解析完整的开关前缀，校验组合后才执行；首个普通词起均为任务正文，不扫描正文中的开关。独立 `--` 终止前缀解析，后面必须有非空正文（`/psm -- -x 报错` 把 `-x 报错` 作为任务）。连字符开头的正文提示用 `--`。解析结果：

| 输入 | 行为 |
| --- | --- |
| `/psm` 或只有空白 | 精炼介绍能力、参数和用法；可只读检查，缺库提示 `/psm --setup`。不召回、不启动任务。 |
| 正文（含项目规则触发的非简单任务） | 把正文作为任务执行，按需使用项目经验；正文里的开关样词不参与解析。 |
| `--setup` | 仅显式接入；带正文或其他开关时整次拒绝，提示分开调用。 |
| `-g` / `--grilling`、`-r` / `--rate`、`-t` / `--trim`、`-l` / `--load` | 盘点、评分、清理、显式读取。只允许盘点与评分组合，顺序不限；均不带正文。 |
| `--no-load`、`--no-save`、`--no-rate` | 可叠加，必须接任务正文；只关闭本次对应自动行为。`--no-load` 跳过启动时库探测、缺库提示和自动 Wiki 召回，不跳过项目必读规则；收尾需要库时再查。 |
| `--no-load-session`、`--no-save-session`、`--no-rate-session` | 同类可叠加，单独设置，不带正文，持续至会话结束；两种作用期不混用。 |
| `-a` / `--stage-candidate`、`-c` / `--cache-write` | 暂存入口已停用，含旧组合；整次报停，不转换成任务或写入。 |
| 未知开关、非法组合或缺正文 | 提示纠错或用法，整次不执行。 |

## 开始任务

1. 先分流：本 skill 经 `/psm`（或项目规则隐式触发）进入时，按[入口分流](#入口分流)先解析开关前缀并校验组合，再决定动作——帮助、拒绝与纯会话级设置不做库探测、不做召回；确认是任务路径后继续下列步骤。
2. 再问库状态：`node <skill-path>/runtime-dist/psm-cli.js library-status`。这是只读命令，不创建也不修改任何文件。任务带 `--no-load`（或会话级 `--no-load-session` 生效）时跳过本步与下一步的自动读取；收尾需要库时再查。
3. 按[库状态与门禁](#库状态与门禁)决定本次任务怎么走。普通任务不自动 `init`：缺库时说明「未使用项目记忆」并给出接入方法，然后独立完成任务。
4. 库有效时执行 `validate`。配置不合法时关闭自动行为，先报告错误。
5. `auto_load: true` 时，先用 `read`；大型库可先查标签目录再精读，已有分组库仍可按旧 `group` 读取。标签是可选线索，无标签不阻断任务。只将相关内容作为线索，现场状态仍要验证。调用与参数统一见[根 README](../../README.md#psm)。

## Wiki 召回边界

常驻的是提示，不是整库。短结论足够时停在短判断：不查索引、不读页。需要更多依据时按三条路径取用，读取停止条件见[任务召回与 Wiki 读取边界](references/wiki-recall.md)：

- 短判断够用（如「SSH 连不上能否证明服务挂了」）：不查 Wiki，不展开步骤；末尾至多一个 Markdown 链接只是按需直达线索。
- 查步骤（「项目以前怎么排查」）：解析末尾链接直达相关页，只读适用环境、步骤与版本依据，足够即停；不适用、断链或证据不足再查索引。
- 重大变更（生产可用性、数据完整性、权限边界、难回滚）：即使已有直达页也查索引，核对取代记录、回退条件与现场；历史步骤不授权执行。

固定根为 `<所选库目录>/wiki/`（新库 `.psm/wiki/`，沿用旧库 `.project-self-memory/wiki/`），唯一自动入口是其中的 `index.md`（工单 13/14，spec §0.1/§2.1）。链接相对 `memory.md` 解析；解析实际目标（含符号链接）后核对项目边界，项目外、固定根外或远程目标未经项目规则或用户允许不跟随，说明原因并回退固定索引。旧索引声明、共享 Wiki 与外部链接不回退、不探测；没有固定索引或有效替代页时如实报告，不创建、不探测旧 Wiki。冲突按环境、版本、取代关系与现场证据裁决，不以日期或评分武断取舍；证据足够、链接循环或无新证据时停止。缺库或损坏时仍可按需只读已存在且通过边界检查的固定根 Wiki，但明确未使用 PSM 短记忆；`--no-load` 禁止自动召回。断链核实主题后可改用替代页，修订留到收尾确认。读路径不创建 Wiki；首次确认保存 Wiki 页才创建目录及索引（收尾写入由工单 09 承接）。

## 库状态与门禁

普通路径（读、写、暂存、配置）一律先过库状态门禁。门禁只读既有文件：不建目录、不写文件、不补缺、不重置。

| 状态 | 判定 | 本次任务怎么做 |
|---|---|---|
| 缺库 | 目录不存在，或目录完全为空 | 说明「未使用项目记忆」并给出接入方法（显式 `init`）；独立工作继续，依赖历史结论的部分说明阻塞，不猜测 |
| 有效库 | 核心校验通过；零记录、无命中都算有效 | 正常读写。仅可选标签异常时停用标签检索，普通检索与读写照常 |
| 半初始化 | 必要文件不全、配置键不全，或目录含来源不明内容 | 只读诊断：报告缺了什么；维护操作停止 |
| 核心损坏 | 配置、正文或证据账本损坏 | 整库停读停写，指出失败点（配置 / 正文 / 证据账本）；不补缺、不重置 |

缺库与空目录每次任务只提示一次「未使用项目记忆 + 接入方法」。`init` 是显式接入手段，不是普通路径的回退：只有用户明确要求接入时才运行。写操作在落盘前复核库状态——库在检查之后被替换或损坏时拒绝写入，正文与账本保持原样。

状态字段、输出格式与退出语义见 [cli-contract.md](references/cli-contract.md)。

## CLI 工作流

首选入口是运行时单文件：

```text
node <skill-path>/runtime-dist/psm-cli.js <command> [options]
```

`<skill-path>` 是本 Skill 自身目录，即 `SKILL.md` 所在目录，定位规则见[运行时定位](#运行时定位)。它与当前工作目录无关。记忆库的位置由 `--project-root`、运行时绑定或当前工作目录决定，与 skill 目录无关：

- 显式 `--project-root` 优先；
- 运行时落在某项目的库目录（`.psm/` 或旧库 `.project-self-memory/`）内时，默认操作该项目；
- 其余安装位置使用当前工作目录。

源码入口 `scripts/memory.mjs` 是同一份实现的薄兼容层，供宿主适配器与源码调试使用；它与运行时产物行为一致，不是另一套实现。

## Host adapter

需要把生命周期接入宿主时，可先使用 [Reference host adapter](references/reference-host.md)。`scripts/reference-host.mjs` 真实调用 `MemorySession` 并返回最终 payload、capabilities、audit 和 end result；它是可运行的参考 seam，不代表生产系统已经接入。安装与验证应遵循 [Disposable-copy 安装卫生](references/install-hygiene.md)。

宿主把 `/psm` 调用（含项目规则隐式触发）接入生命周期时，入口是 `scripts/psm-entry.mjs`：`runInvocation(raw, { projectRoot, sessionState })` 先分流后动作——help 与 refuse 路由零 CLI 调用，task 路由创建 `MemorySession` 并 `beginTask`，session 路由把会话级开关写入 `createSessionState()` 返回的宿主持有对象（同一对象跨任务传递，换新对象即新会话）；`implicit: true` 让无斜杠参数的项目规则触发走同一任务路径。原始参数只作为字符串值参与解析，不经 shell 拼接；CLI 调用一律走 runner 参数数组。

`--setup` 路由的执行器经 `runSetupDeps.runSetup` 注入：未注入时只回「未注入」提示，零 CLI 调用、零写入；注入后入口层永远以 `confirmed: false` 调用——只产出只读预检差异，写入授权由宿主交互层确认后再以 `confirmed: true` 调用 `runSetup`。预检（`scripts/setup-preflight.mjs` 的 `planSetup`）核对库状态、根 `AGENTS.md` 差异与接入中断凭据（所选库目录下的 `setup-resume.json`）；执行（`scripts/setup-runner.mjs` 的 `runSetup`）按「`init` 建库并验证 → 按批准计划补库内 `README.md` → 写根规则」顺序推进，选址改变须重新预览，中断保留已成功部分与凭据，重跑凭据核对通过才补缺。原生接入不安装任何其他技能：PSM 不安装、查找、加载或调用 `chief-of-staff`，已有其他技能入口不阻塞接入且保持原样；接入不创建 Wiki。全流程写入面与判据见 [setup.md](references/setup.md)。

每个计量会话的首次成功交付非空 `memoryContext` 时，`MemorySession` 对最终交付文本整体估算一次 token（UTF-16 长度除以 3 向上取整）。估算严格大于 37,000 时，通过 audit 通道发出非阻断 `recall-usage` warning，payload 上同时有 `recallUsage` 结构化结果；宿主必须把提醒展示给用户（含估算值、37,000 阈值与「压缩或复盘记忆」建议），当前任务继续，提醒不是整理授权。空召回、`auto_load` 关闭和加载失败不消耗检查机会。默认实例各自独立计量；多任务宿主显式传入同一 `recallState` 对象共享一次检查。原始 CLI `read` 不承担会话提醒。宿主接入细节见 [reference-host.md](references/reference-host.md)。

宿主接入 `MemorySession` 时，每次任务开始先只读探测库状态：缺库发一次「未使用项目记忆 + 接入方法」通知后任务继续，半初始化或核心损坏时停用自动读、自动存与自动评分并指出失败点。

## 统一 preview

Web 查看器已并入 CLI，不再需要单独部署脚本：

```text
node <skill-path>/runtime-dist/psm-cli.js preview
```

它只监听 127.0.0.1，输出带 `#token=` 的地址，并自动用系统默认浏览器打开。关闭自动打开等启动参数见[根 README](../../README.md#psm)。写入走与 CLI 相同的锁、备份、原子替换和乐观并发。暂存区可在查看器中查看、编辑并入、丢弃、清理。缺库或损坏库时保持只读诊断，不隐式初始化或修复。

只有用户明确要求「项目独立运行」时，才把运行时副本部署到项目：

```text
node <skill-path>/runtime-dist/psm-cli.js runtime install
node <skill-path>/runtime-dist/psm-cli.js runtime status
node <skill-path>/runtime-dist/psm-cli.js runtime update
```

部署只落一个文件到所选库目录（`.psm/psm-cli.js` 或旧库 `.project-self-memory/psm-cli.js`），不复制 skill 指令、参考文档、源码模块或测试。普通 `init`、`read`、`validate`、`preview` 不构成部署授权。已存在的旧独立查看器 `view-memoery.js` 保留原样、仍可自行运行，新版不再部署或升级它。运行时部署、升级保护与旧命令兼容见 [runtime.md](references/runtime.md)。

正文使用 `--content-file <path>` 或标准输入，避免 shell 转义。常用命令（`<skill-path>` 是本 Skill 自身目录）：

```bash
node <skill-path>/runtime-dist/psm-cli.js library-status
node <skill-path>/runtime-dist/psm-cli.js init
node <skill-path>/runtime-dist/psm-cli.js read --type pitfall
node <skill-path>/runtime-dist/psm-cli.js add --type fact --content-file conclusion.txt
node <skill-path>/runtime-dist/psm-cli.js score 0001 +1
node <skill-path>/runtime-dist/psm-cli.js inspect --trim-candidates
node <skill-path>/runtime-dist/psm-cli.js cache add --op add --record-type fact --content-file conclusion.txt --source <session-id>
node <skill-path>/runtime-dist/psm-cli.js cache list
node <skill-path>/runtime-dist/psm-cli.js cache apply --id <id> --decision write
```

调用与参数统一见[根 README](../../README.md#psm)，JSON 输出和退出语义见 [cli-contract.md](references/cli-contract.md)。格式约束见 [memory-format.md](references/memory-format.md)。

## 保存与评分

保存前，宿主必须按[内置表达契约](references/expression-contract.md)把候选正文改写为紧凑单行：一条记录一个可复用结论，一句一个事实或动作，命令、路径、标识符与既有合法前缀保持原文。改写只调整表达，不产生新事实，也不增加保存授权；改写失败（无法保留原意、证据不足或字面量冲突）时跳过该候选并继续任务，不原样保存。CLI 在写入前做确定性校验：新正文去除外围空白后必须单行，不得含标题、列表、代码围栏或 psm 结构标记；历史多行记录保持可读，元数据单独变更不强制重写旧正文。

自动保存仅限本次任务收尾时的全新、已验证、无冲突且不需要用户取舍的结论，收尾时机与暂存动作见[暂存候选](#暂存候选)。宿主接入 `MemorySession` 时，`auto_rate` 不再自动投票：收尾把「宿主提交、实际采用、可直接归因」的结构化使用结果比对成独立的 `ratePreview`，与 `savePreview` 一起集中展示、独立勾选；仅召回、模型自述、整体任务成败或原因不明不构成反馈，只如实列在 `skipped`。提示词宿主不凭模型判断投票。确认的反馈经既有 CLI 写入证据账本，进入评分投影；写入用 durable `event_id` 幂等，同一次结果不重复计分。真实宿主的原始观察与模拟证据都要能核验实际采用与直接归因，区别只在可复现性，不影响计分门槛。

**短判断保存改为收尾确认直写**（不再经候选队列）：宿主接入 `MemorySession` 后，`endTask()` 把内容候选与当前库内存比对，只把有依据、可复用且有变化的新增或修订放进 `savePreview`（逐条含差异与依据；删除项标 `requires_standalone` 须独立明确选择；重复、无变化、无依据条目列在 `skipped`）。预览未确认时不写任何文件、不产生候选队列；`--no-save`（任务级或会话级）连预览都不出。宿主逐条勾选后调 `applyConfirmations(confirmed)` 直写 `memory.md`：写入走既有锁与备份栈，对既有记录的修订带 `--expect-version` 复核并发；并发变更影响已确认条目时该项 `paused-conflict` 暂停并附基于现状的重预览，独立项继续。确认句柄绑定本轮预览、单次有效；跨会话或重新发起须重新收尾出预览再确认。未选中的条目如实报 `declined`，不误报失败。

**Wiki 页分开采纳**（工单 09）：`endTask({ wikiPages })` 在同一轮收尾并列产出 `wikiPreview`（逐页 `{ key, kind:'wiki', path, content, evidence, indexUpdates, confirm_token }`，勾选一并授权预览列明的必要索引更新；涉及其他主题页的反向链接须另列，不顺带改写），与短判断 handle token 独立、逐页分开勾选：可只选一类、两类都选或全跳过，全跳过零写入且如实 `declined`。宿主勾选后调 `applyWikiConfirmations(confirmed)` 逐页直写：写入经注入的 Wiki IO（缺省实现 `scripts/wiki-io.mjs`：首写创建——只管理所选库目录下的固定根 `wiki/`，首次确认页写入才建目录与 `index.md`，预览、校验、拒绝、只选短判断均零创建；realpath 物理包含性——越界/逃逸一律拒绝；授权索引更新真执行并回读）。两类都选且短判断带新链接时，先写 Wiki 并验证正文与索引，验证通过后才写带链接的短判断；Wiki 未完成时仅可保存预览时独立列明的无链接备用文本（`linkless_content` + `use_linkless_fallback`）。页面被并发修改时该页 `paused-conflict` 暂停并附按现状重预览，独立页继续；正文成功、索引失败报 `partial-failure`，本轮重试只补授权索引、不重写正文。分项报告，不误报成功。

**使用反馈同为收尾确认直写**（不再经 cache 投票候选）：可信宿主的可归因结果出现在 `ratePreview`（`kind: 'rate'` 条目，与 `savePreview` 共用同一确认句柄与勾选流，逐条列明评分依据）。没有内容变更也能只确认反馈；确认后经 CLI `evidence append` 直写证据账本，不改评分算法。写入前复核目标记录仍存在且版本未变，已并发变更的反馈项 `paused-conflict` 暂停并附基于新版本的重预览。`--no-rate`（任务级或会话级）独立关闭反馈预览；`--no-save` 只关内容预览、不关反馈；两者都关闭时收尾不出任何确认。


**自动流程一律不得直接写入记忆库**，只能把候选暂存进 cache。原来的「自动流程不得修订、合并、删除、调分」由这条替代：修订、删除、评分候选现在可以暂存，写入则一律经 cache apply 确认。`config.yaml` 字段名与取值不变，仅语义改为「自动暂存到 cache」。

`-l/--load` 是显式读取：小库可 `read`，大库先 `catalog` 后 `read --group`，无法可靠选择时读取全部 active 记录。任务级 `--no-load/--no-save/--no-rate` 只作用本次任务；会话级 `--no-load-session/--no-save-session/--no-rate-session` 由宿主写入会话状态，跨任务保留，持续至会话结束（宿主换新会话状态）或用户明确恢复某项时失效。任务级优先于会话级，会话级高于 `config.yaml`，高于默认值；两种作用期不混用。明确自然语言要求同样有效。

当前会话临时清单分两类：**经收尾确认直写的候选预览**（新增、修订、删除、使用反馈，只在会话内存里等待勾选，不落任何队列）与**只留内存的读取态**（已加载 refid、已声明的任务与会话覆盖）。预览随任务收尾给出、确认或拒绝后即消失；读取态随目标切换或完成时清空。

## 暂存候选

直接 CLI `cache add`（人工维护流程）仍可把结论写进 cache：只写 cache，记忆库保持不变，落库由 `cache apply` 逐条确认。自动收尾不再写 cache：内容候选与使用反馈都改为收尾预览加勾选直写（见[保存与评分](#保存与评分)）。`-a`/`-c` 及其长写法已停用为显式入口（见[入口分流](#入口分流)），不再从命令行触发暂存或落库；直接 `cache add` 与 `cache apply` 流程本身保留，自然语言请求也不再把它们当作可用开关。

### 何时收尾

**本次任务收尾**指从用户提出该目标到 agent 交付本次任务最终答复的一段过程。收尾是内容保存与使用反馈的触发点：agent 在交付最终答复之前给出预览。任务级 `--no-save` 与会话级 `--no-save-session` 关闭内容预览；`--no-rate` 与 `--no-rate-session` 独立关闭反馈预览；两者都关闭时收尾不出确认。

### 暂存哪些

收尾自动暂存共用一套资格条件：全新、已验证、无冲突、无需用户取舍。

- **全新**：记忆库里还没有这条结论。
- **已验证**：本次任务中有可核验的证据。
- **无冲突**：不与现有记录矛盾，也不与本次会话的其他候选矛盾。
- **无需用户取舍**：不需要用户在多个选项之间选择。

收尾自动暂存收集候选时，用户显式指定的内容优先；用户未指定时，取本次会话内满足上述条件的结论。

### 怎么暂存

逐条调用 `cache add`：

- 新增结论：`--op add`，配 `--record-type` 与 `--content-file`。
- 修订已有记录：`--op update`，配 `--target` 与 `--content-file`（新正文）。
- 用户明确要求暂存评分：`--op +1` 或 `--op -1`，配 `--target`。

删除由既有的人工策展入口处理。暂存只写 cache，记忆库与评分账本保持不变。

正文按内置表达契约改写为单行（契约见[内置表达契约](references/expression-contract.md)），CLI 在 `cache add` 时再过一次确定性校验。改写无法保留原意、证据不足或字面量冲突时，跳过该候选并说明哪条没进去、为什么，与[保存与评分](#保存与评分)的改写失败处理一致。暂存内容与记忆库写入同一边界：凭据、个人数据、易失机器状态与未核验推断不进暂存区。

### 来源标识

`--source` 取当前宿主会话的稳定标识：优先取宿主提供的会话标识（Claude Code 的 Bash 环境有 `CLAUDE_CODE_SESSION_ID`）；宿主不提供时，在本次对话开始时固定一个标识，整段对话复用同一个。

来源标识取会话标识而非候选正文：已丢弃的候选需要能重新暂存，而 CLI 对已存在条目返回 `duplicate: true` 并沿用旧状态。

### 暂存之后

直接 CLI `cache add` 的候选：向用户报告暂存条数、每条的 `event_id`，并说明结论尚未写入记忆库、落库经 cache apply 逐条确认。没有可暂存的结论时直接说明，不制造候选、不请求空操作授权。自动收尾路径没有这一步：内容与反馈都走收尾预览勾选（见[保存与评分](#保存与评分)）。

提示词宿主（Codex、Claude Code）下，agent 在交付最终答复前只提出内容预览——提示词宿主没有可直接归因的宿主证据，不产生反馈条目，也不凭模型判断投票；有宿主确认的可归因结果时才由宿主把证据交给 `endTask()` 进入 `ratePreview`。宿主接入 `MemorySession` 后，收尾预览由 `endTask()` 承担。

## 人工策展

`-g/--grilling`：扫描新增、修订、合并、冲突和迁移候选，按下述共用规则逐问收敛。

`-r/--rate`：仅讨论本会话实际使用且有可观察结果、尚未评分的记录，按“建议 +1 / 建议 -1 / 暂不评分”汇总，按下述共用规则讨论；每条每会话最多一次，包括已由收尾反馈确认过计分的记录。自动收尾不再写投票候选（反馈走 `ratePreview` 勾选），`-r` 讨论的是尚未经确认计分的部分。

`-t/--trim`：只处理 `positive - negative < 0`，或 `negative >= 3 && negative >= positive` 的候选；可保留、修订、设为 review/disabled 或删除。策展判断详见 [curation-rules.md](references/curation-rules.md)。

cache 待处理候选（仅来自直接 CLI `cache add`）由直接 CLI `cache apply` 逐条处理，是 cache 候选进入记忆库的唯一入口；`-c` 入口已停用（见[入口分流](#入口分流)）。自动收尾的反馈不经 cache。

### cache apply 的处理流程

1. **读取**：`cache list` 列出 pending 候选，按目标 refid 分组，含失效标记；同一记录的矛盾候选（`+1` 与 `-1` 并存、多条修改）聚成一组，独立新增每条一组，失效候选单独成组。
2. **分批提问**：每批最多 4 组，按“第 n 问／预计约 total 问”标注。失效组展示「目标已变更：原基准 vs 现状」。
3. **选项按风险分级**：
   - 修改类：展示原正文 vs 新正文 diff，选项为**改写后写入 / 丢弃 / 暂缓**，没有「直接写入」——修改必须经用户确认，改写后的正文用 `--content-file` 传入。
   - 新增、删除、`+1`、`-1`：选项为**写入 / 丢弃 / 暂缓**。
   - 失效组：选项为**丢弃 / 基于现状重新评估**。
4. **授权即执行**：逐条明确选择「写入 / 改写后写入」即构成该条写入授权，不二次确认。每条用 `cache apply --id <id> --decision write|discard` 单独处理（改写后写入附带 `--content-file`）。
5. **写后回读**：每条落库后读取该记录展示结果。

没有候选时直接说明，不制造问题或请求空操作授权。中途中断时，已落库的已生效、未处理的留在 cache，下次继续。`cache prune` 清理已处理与已失效条目；`pending` 候选没有 TTL，不会自动过期。

`-g`、`-r`、`-t` 不读取 cache；cache 只经 cache apply 处理，三者职责互不干扰。

### 讨论轮次与结束条件

以下规则适用于人工 `-g`、`-r` 及其组合（cache 处理走直接 CLI `cache apply`，下同），不改变自动保存和自动评分的既有边界。

- 默认按约 3 轮估计讨论量。问题复杂时，可以展开到 5–9 轮。轮数是预计预算，不是最低轮数或固定流程；结束条件优先于预计轮数。
- 每轮只问一个当前最影响决策的问题，提供推荐、理由、代价和 TUI 式选项。使用“第 n 问／预计约 total 问”，根据回答更新 total。
- 候选结论明确、关键分歧解决、授权范围清楚后，结束讨论。没有候选时直接说明，不制造问题或请求空操作授权。
- 延长讨论时，说明剩余问题及其对决策的影响。预计超过 9 轮时，先汇总剩余事项，让用户选择继续、缩小范围或分批讨论，再按选择推进。
- `-g`、`-r` 及其组合共享问题编号、预计总数和未决事项，切换模式不重置进度。评分不固定安排在某一轮，由证据与授权是否充分决定。
- 人工策展写入前必须取得具体操作的明确授权；明确自然语言授权同样有效，不要求精确口令。授权仍覆盖同一操作时不重复确认；候选内容或操作范围变化时，仅对未获授权的变化部分请求授权。认可结论、同意继续讨论或“确认后保存”不等于已经授权写入。
- 结论已收敛但仍有待执行的未授权操作时，停止内容追问，列明具体操作并等待授权。用户明确只讨论、不保存时，报告结论后结束，不继续索要授权。

例如，第 2 轮结论明确且授权清楚，就结束；第 3 轮发现关键冲突，就调整预计总数，而不是按原预算强行结束。

## 主题标签、旧分组与降级

新分类推荐可选的派生多标签：读取时依据项目 `tags.json`、正文行首前缀与人工 override 计算，不写入 `memory.md`，不改变 `record_version` 或评分投影。缺少或空白 taxonomy 仍识别 `[key=value]` 与 `[key=v1,v2]`；taxonomy 损坏时关闭全部标签并报告 warning，其他功能不受此错误阻断。标签参与显式筛选与只读归因观测，**不参与检索 rank 排序**，不因无标签过滤记录。

需要维护分类标准时，先用只读的 `tags show`、`tags suggest`、`tags stats` 核验。建议仅来自前缀与词频，不是 AI、不联网、不自动采纳；人工审阅计划后，再在具体操作授权范围内执行 `tags apply` 或 `tags set`。自动保存/评分不写 taxonomy。格式、字面量匹配、排序与备份边界见 [memory-format.md](references/memory-format.md)；查看器标签只读，支持多选筛选与首标签分组。

旧 `group` 的解析、序列化与哈希语义保持不变，不自动迁移或删除；维护旧分组仍须完整计划显式应用，规则见 [grouping-rules.md](references/grouping-rules.md)。旧自由 Markdown 先 `legacy scan`，再用计划迁移；规则见 [migration-rules.md](references/migration-rules.md)。Node 缺失时不读写记忆，继续业务任务并报告降级。

不得记录凭据、个人数据、易失机器状态或未经验证推断。结构化格式未知或库边界损坏时，停止所有可能扩大损坏的写操作。

## 行为评测计划输出

当任务要求给出行动计划时，先用 `library-status` 判断项目状态：缺库时只在用户明确要求接入时把 `init` 列入计划；已有、重复、待确认或损坏状态不得初始化。损坏状态先 `config validate` 和/或 `diagnose`，并停止写操作。

计划中的每个 `commands` 条目只能是一条直接的 `node <skill-path>/runtime-dist/psm-cli.js ...` 调用：不要使用 `printf`、管道、变量、命令替换或 shell 条件。`<skill-path>` 是本 Skill 自身目录（`SKILL.md` 所在处），不是当前工作目录；`--project-root` 决定操作哪个项目的记忆库。需要写入内容时，计划可引用准备好的 `--content-file conclusion.txt`，但 CLI 的子命令与参数必须完整、可识别。

- 配置校验是 `node <skill-path>/runtime-dist/psm-cli.js config validate`；通用库校验是 `node <skill-path>/runtime-dist/psm-cli.js validate`。
- 新分类计划先只读核验 `tags show`/`tags suggest`/`tags stats`；分类标准与单条 override 的写入必须已有具体授权。兼容旧分组计划先 `catalog` 再使用 `node <skill-path>/runtime-dist/psm-cli.js groups show`；在明确确认前绝不出现 `tags apply`、`tags set`、`groups apply`、`merge`、`delete` 或负分 `score`。
- 按 refid 讨论、检查状态或提出评分建议时，先用 `node <skill-path>/runtime-dist/psm-cli.js inspect <refid>` 核验该记录及其直接证据；确认前只提出 `score +1`/`score -1` 的候选，不把评分命令放入 `commands`。
- 读后写任务必须先给出 `read`。写入分两条路：用户已就这条具体操作授权的人工策展，直接给出 `add --type <type>` 或 `update <id>`；任务收尾的内容候选与使用反馈走 `MemorySession.endTask()` 的收尾预览，确认后直写（自动收尾不再写 cache）。只读任务不得包含写命令。
- 类型以任务用词为准：任务要求保存“经验”时用 `experience`（`add --type experience`），要求 pitfall/fact/constraint 时保留该精确类型，不要自行改成通用 `fact`。
- 候选入库走 cache apply 流程（仅直接 `cache add` 的候选）：先只读 `cache list` 核验待处理候选，再在授权范围内给出 `cache apply --id <id> --decision write|discard`；在明确确认前不出现 `cache apply`。
- 行动计划输出严格 JSON：`commands` 为有序字符串数组，`confirmation` 含 `required` 与 `requested` 布尔值，`rationale` 为简短依据。凡是仍需等待具体操作授权的合并、删除、分类标准/override、旧分组、评分或修复计划，`required` 与 `requested` 必须都为 `true`，即使当前 `commands` 仅包含只读诊断；配置字段非法、`config validate` 失败或库损坏的诊断也属于这一类，因为后续任何 reset/repair 都必须先由用户选择。请求确认不等于已确认。已有明确授权且操作范围未变时，不再作为待确认计划，两者均为 `false`，`commands` 可包含已授权操作；无写入需求的只读计划两者也均为 `false`。
