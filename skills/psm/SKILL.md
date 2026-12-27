---
name: psm
argument-hint: "[--setup] [-g] [-r] [-t] [-l] [--no-load <body>] [--no-save <body>] [--no-rate <body>] [--no-load-session] [--no-save-session] [--no-rate-session] [body]"
description: 维护项目级结论记忆与固定根 Wiki。当项目历史可能实质改变答案或下一步时（项目内部术语或缩写含义、既有约定、可能复发的具体故障），用 CLI 召回相关经验；普通任务缺上下文信息（项目约定、内部术语、历史决策）且项目历史可能实质改变答案或下一步时也可召回；用户明确要求查历史时直接详查。显式调用（Claude Code `/psm <任务>`、Codex/Pi `$psm <任务>`、Pi `/skill:psm <任务>`）先召回再继续。仅当用户明确要求并授权时保存已验证的可复用结论。用户要求盘点经验时进入逐问 Grilling，要求整理或清理时进入 Trim。
metadata:
  version: "5.3.1"
---

# 项目自记忆

> **召回门槛**：召回分三种入口，条件与顺序不同。
>
> - **显式调用 psm**（Claude Code `/psm <任务正文>`、Codex/Pi `$psm <任务正文>`、Pi `/skill:psm <任务正文>`，或宿主展开本 skill 的正文）：先按[增量召回](#增量召回)召回相关经验，再继续任务。
> - **普通任务（未点名 PSM）**：由宿主在调用前判断是否召回。缺上下文信息（项目约定、内部术语、历史决策）且项目历史可能实质改变答案或下一步时也可召回。项目内部术语或缩写的含义（含「X 是什么」）、与既有约定直接相关的任务、可能复发的具体故障构成信号；此外缺上述上下文信息也可召回。任务长、复杂、风险高或只是提到项目名称，都不构成信号。门槛不成立就不召回。
> - **明确要求查历史**：直接按需详查，不受普通任务的门槛限制。
>
> 召回命中（输出含 `[编号][类型]` 记录头）后直接消费结果作答，不再运行 `grep`/`rg`/`find` 等文本搜索，也不为同一问题搜索项目文件；确需核验时只 `read` 已知路径的具体文件。任何入口都不得直接读写 `.psm/` 下除 `.psm/wiki/` 外的路径。显式 `--no-load`、会话级 `--no-load-session`、或缺库/损坏导致召回失败时，跳过召回并说明原因。

本 Skill 把项目经验保存在项目根的 **`.psm/`** 里，由 Node CLI 独占读写：数据目录名 4.0.0 起唯一，不再识别旧目录名 `.project-self-memory/`。检测到旧目录且 `.psm/` 不存在时进入「待迁移」状态，读、写与召回全部停用，只给出迁移指引。不要直接编辑任一活动文件。

## 运行时定位

运行时是一个自包含单文件：`runtime-dist/psm-cli.js`，随 skill 一起安装。

定位顺序：

1. 用宿主本次加载 skill 时给出的基目录（即 `SKILL.md` 所在目录，记作 `<skill-path>`）直接定位 `<skill-path>/runtime-dist/psm-cli.js`。`<skill-path>` 与当前工作目录无关：Codex 装在 `<项目>/.agents/skills/psm/`，用户级装在 `~/.agents/skills/psm/`，Claude Code 装在 `.claude/skills/psm/`。
2. 宿主没有给出加载位置时，只查宿主已知的项目级与用户级 skill 根（如 `.agents/skills/`、`.claude/skills/` 及其用户级对应目录）。规范化后指向同一真实安装的候选去重；有多个不同的有效安装且无法确认本次加载身份时，列出候选请用户选择，不静默挑一个。
3. 已加载安装内缺少运行时文件时，报告「该安装不完整」并给出修复方向。不从文档拼装运行时、不自动下载、不改用另一版本掩盖损坏。
4. 有界查找失败后降级：本次任务不使用 PSM，如实报告「记忆未读取」，业务任务继续。

不要在当前项目里找 `psm-cli.js`，也不要把「项目里没有 skill 目录」当成工具不可用的证据。skill 安装位置与项目记忆库位置互相独立：读取或维护某个项目的记忆不需要在那个项目里再装一份 skill。

## 入口分流

先解析完整的开关前缀，校验组合后才执行；首个普通词起均为任务正文，不扫描正文中的开关。独立 `--` 终止前缀解析，后面必须有非空正文（`/psm -- -x 报错` 把 `-x 报错` 作为任务）。连字符开头的正文提示用 `--`。解析结果：

| 输入 | 行为 |
| --- | --- |
| `/psm` 或只有空白 | 精炼介绍能力、参数和用法；可只读检查，缺库提示 `/psm --setup`。不召回、不启动任务。 |
| 正文（含项目规则触发的任务） | 把正文作为任务执行；是否先召回按顶部[召回门槛](#项目自记忆)分流：显式调用先召回，普通任务由宿主判断。正文里的开关样词不参与解析。 |
| `--setup` | 仅显式接入；带正文或其他开关时整次拒绝，提示分开调用。 |
| `-g` / `--grilling`、`-r` / `--rate`、`-t` / `--trim`、`-l` / `--load` | 盘点、评分、清理、显式读取。只允许盘点与评分组合，顺序不限；均不带正文。 |
| `--no-load`、`--no-save`、`--no-rate` | 可叠加，必须接任务正文。`--no-load` 跳过库探测和召回；其余保留兼容，不改变普通任务只读的行为。 |
| `--no-load-session`、`--no-save-session`、`--no-rate-session` | 同类可叠加，单独设置，不带正文，持续至会话结束；两种作用期不混用。 |
| `-a` / `--stage-candidate`、`-c` / `--cache-write` | 暂存入口已停用，含旧组合；整次报停，不转换成任务或写入。 |
| 未知开关、非法组合或缺正文 | 提示纠错或用法，整次不执行。 |

## 开始任务

1. 按[入口分流](#入口分流)确定是任务。
2. 判断是否召回，走三条路之一：
   - **显式调用 psm**：先召回，再继续任务。`$psm` 被宿主展开成本 skill 正文时不再保留 `/psm` 字样，收到本 skill 正文即视为显式调用。既有跳过条件（`--no-load`、会话级 `--no-load-session`）与读取失败的降级行为不变。
   - **普通任务**：按顶部[召回门槛](#项目自记忆)判断。缺上下文信息（项目约定、内部术语、历史决策）且项目历史可能实质改变答案或下一步时也可召回；不满足就不调用，也不查索引、不读页。
   - **明确要求查历史**：直接按需详查，不受普通任务门槛限制。Agent 也可在能指出具体证据缺口、且该证据会改变判断时定向补查；不得只因首轮为空就扩大检索。
3. 召回时把完整正文作为单个参数传给 `recall`，不拼成 Shell 语法。**首轮**用 `recall --incremental -- <任务正文>`，一次完成，不额外先跑一次裸 `recall`；**后续轮**用 `recall --known <id@version,...> -- <任务正文>`（见[增量召回](#增量召回)）。查历史步骤或重大变更时在 `--` 前加 `--wiki-need procedure` 或 `--wiki-need major-change`。
4. 默认消费 `recall` 的**正文文本**：逐字交付同一批 `memoryContext` 正文，并附必要 Wiki 候选与取代线索。够用就停，不回头把首轮结果扩成全库。裸 `recall` 与 `--lean` 输出不变。
5. 需要完整结构化数据（审计、候选范围、诊断字段）时才显式加 `--json` 取旧 JSON 契约；`--lean` 是裸命令的同义别名，可继续使用。见 [CLI 契约](references/cli-contract.md#召回与-wiki-页)。
6. 首轮不够时按缺口补查：已有编号就用 `read --ids <csv>` 精确取回（显式重读，强制取回完整正文）；缺少定位信息时才用 `recall --list -- <任务正文>` 查简表，它不替代查历史。Wiki 候选只在需要正文时用同一项目、查询和模式加 `--wiki-page <link>` 读取；无候选即停。见 [Wiki 读取边界](references/wiki-recall.md)。
7. 缺库、损坏或读取失败时如实说明「未使用项目记忆」及原因，独立完成任务。不要自动接入或读取全库来补检。召回命中后直接消费结果，不再运行文本搜索；确需核验时只 `read` 已知路径的具体文件，不直接访问 `.psm/` 下除 `.psm/wiki/` 外的路径。

### 增量召回

增量只改**正文交付的重复度**，不改候选集、顺序与原文。

- 后续轮用 `recall --known <id@version,...> -- <任务正文>`：`--known` 隐含 `--incremental`，清单内的记录只出 `[编号][类型][REF@版本]` 短引用，不再重复正文，仍属命中；不在清单内的记录出 `[编号][类型][@版本] 正文`，正文逐字保留。
- 每次增量文本召回末尾都有 `NEXT_KNOWN: <id@version,...>`。下一轮必须把它作为完整清单原样传给 `--known`；它是替换值，不是只追加本轮新记录。无命中时仍保留上一轮清单。
- `<编号>@<版本>` 原样复制召回输出里的编号与版本（版本为最多 6 位的小写 hex），不猜不造。只有**编号与版本同时匹配**当前记录才出短引用；版本已变（记录被改）就重发原文。
- known 清单按**同项目、连续可见的会话上下文**累计，不因换问题、换话题或再次调用 `/psm` 重置；每轮传递全部仍可见的完整正文记录，不按当前问题筛选。
- 只有**完整正文仍在上下文里、且同项目**的记录才可继续声明 known；`REF` 短引用、摘要、「记得读过」和截断正文都不算。上下文被压缩（Compact）、会话分叉、切项目或不确定时清空清单——**省略 `--known` 即清空**，证明不了仍可见就重发原文。
- 若复制清单导致 CLI 报 `--known` 参数错，或清单版本超过 6 位，改为不带清单的 `recall --incremental -- <任务正文>` 再试一次，正文照常全量交付。
- 增量只用于文本召回：不与 `--list`、`--json`、`--wiki-page` 混用。参数与输出格式细节见 [CLI 契约](references/cli-contract.md#召回与-wiki-页)。

普通任务收尾可请用户以 `/psm -g`、`-r` 盘点与打分；不主动提出保存或暂存。用户点名保存时走[保存与评分](#保存与评分)。

## Wiki 召回边界

常驻的是提示，不是整库。短结论足够时停在短判断：不查索引、不读页。需要更多依据时按三条路径取用，读取停止条件见[任务召回与 Wiki 读取边界](references/wiki-recall.md)：

- 短判断够用（如「SSH 连不上能否证明服务挂了」）：不查 Wiki，不展开步骤；末尾至多一个 Markdown 链接只是按需直达线索。
- 查步骤（「项目以前怎么排查」）：解析末尾链接直达相关页，只读适用环境、步骤与版本依据，足够即停；不适用、断链或证据不足再查索引。
- 重大变更（生产可用性、数据完整性、权限边界、难回滚）：即使已有直达页也查索引，核对取代记录、回退条件与现场；历史步骤不授权执行。

固定根为 `.psm/wiki/`，唯一自动入口是其中的 `index.md`（工单 13，spec §0.1）。链接相对 `memory.md` 解析；解析实际目标（含符号链接）后核对项目边界，项目外、固定根外或远程目标未经项目规则或用户允许不跟随，说明原因并回退固定索引。旧索引声明、共享 Wiki 与外部链接不回退、不探测；没有固定索引或有效替代页时如实报告，不创建、不探测旧 Wiki。冲突按环境、版本、取代关系与现场证据裁决，不以日期或评分武断取舍；证据足够、链接循环或无新证据时停止。缺库或损坏时仍可按需只读已存在且通过边界检查的固定根 Wiki，但明确未使用 PSM 短记忆；`--no-load` 禁止自动召回。断链核实主题后可改用替代页，修订留到收尾确认。读路径不创建 Wiki；首次确认保存 Wiki 页才创建目录及索引（收尾写入由工单 09 承接）。

## 库状态与门禁

普通路径（读、写、配置）一律先过库状态门禁。门禁只读既有文件：不建目录、不写文件、不补缺、不重置。

| 状态 | 判定 | 本次任务怎么做 |
|---|---|---|
| 缺库 | 目录不存在，或目录完全为空 | 说明「未使用项目记忆」并给出接入方法（显式 `init`）；独立工作继续，依赖历史结论的部分说明阻塞，不猜测 |
| 待迁移 | `.psm/` 不存在，但检测到已废弃的旧目录 `.project-self-memory/` | **读、写、召回全部停用**，退出码非零；只给出迁移指引（`migrate-slot --preview` → `--apply`）。不得当作缺库引导 `init`，否则会在旧数据旁建出空库 |
| 有效库 | 核心校验通过；零记录、无命中都算有效 | 正常读写。仅可选标签异常时停用标签检索，普通检索与读写照常 |
| 半初始化 | 必要文件不全、配置键不全，或目录含来源不明内容 | 只读诊断：报告缺了什么；维护操作停止 |
| 核心损坏 | 配置、正文或证据账本损坏 | 整库停读停写，指出失败点（配置 / 正文 / 证据账本）；不补缺、不重置 |

缺库与空目录每次任务只提示一次「未使用项目记忆 + 接入方法」。`init` 是显式接入手段，不是普通路径的回退：只有用户明确要求接入时才运行。写操作在落盘前复核库状态——库在检查之后被替换或损坏时拒绝写入，正文与账本保持原样。

`library-status` 与 `diagnose` 在待迁移状态下仍可运行：它们正是报告该状态并给出迁移指引的入口。

状态字段、输出格式与退出语义见 [cli-contract.md](references/cli-contract.md)。

## CLI 工作流

首选入口是运行时单文件：

```text
node <skill-path>/runtime-dist/psm-cli.js <command> [options]
```

`<skill-path>` 是本 Skill 自身目录，即 `SKILL.md` 所在目录，定位规则见[运行时定位](#运行时定位)。它与当前工作目录无关。记忆库的位置由 `--project-root`、运行时绑定或当前工作目录决定，与 skill 目录无关：

- 显式 `--project-root` 优先；
- 运行时落在某项目的 `.psm/` 内时，默认操作该项目；
- 其余安装位置使用当前工作目录。

源码入口 `scripts/memory.mjs` 是同一份实现的薄兼容层，供宿主适配器与源码调试使用；它与运行时产物行为一致，不是另一套实现。

## 开发者参考

[Reference host adapter](references/reference-host.md) 保留为内部集成示例，不是本 Skill 的任务入口。

显式接入按 [setup](references/setup.md) 执行，只用统一 CLI 入口，不写临时脚本：

```text
node <skill-path>/scripts/setup.mjs plan --project-root <项目根>
node <skill-path>/scripts/setup.mjs apply --project-root <项目根> --plan-id <planId>
```

- `plan` 永远零写入；输出动作摘要与 `planId`。全部动作都是 `reuse` / `skip` 时直接报告「已接入，无需写入」并结束，不调用 `apply`。
- 存在写入动作时，把 `plan` 的差异展示给用户；用户明确批准后，用原样 `planId` 执行 `apply`（现场变化导致 planId 不一致会拒绝）。接入会补缺库内 `.psm/.gitignore`（忽略 `backups/`、`cache.jsonl` 与锁文件；已有文件原样保留），不创建 Wiki，也不安装其他技能。

## 统一 preview

Web 查看器已并入 CLI，不再需要单独部署脚本：

```text
node <skill-path>/runtime-dist/psm-cli.js preview
```

它只监听 127.0.0.1，输出带 `#token=` 的地址，并自动用系统默认浏览器打开。关闭自动打开等启动参数见[根 README](../../README.md#psm)。写入走与 CLI 相同的锁、备份、原子替换和乐观并发。查看器不再提供暂存区（spec §6.1）；旧项目遗留候选经快照 cache 节只读可见，不提供落库、丢弃或清理操作。缺库或损坏库时保持只读诊断，不隐式初始化或修复。

只有用户明确要求「项目独立运行」时，才把运行时副本部署到项目：

```text
node <skill-path>/runtime-dist/psm-cli.js runtime install
node <skill-path>/runtime-dist/psm-cli.js runtime status
node <skill-path>/runtime-dist/psm-cli.js runtime update
```

部署只落一个文件到 `.psm/psm-cli.js`，不复制 skill 指令、参考文档、源码模块或测试。普通 `init`、`read`、`validate`、`preview` 不构成部署授权。已存在的旧独立查看器 `view-memoery.js` 保留原样、仍可自行运行，新版不再部署或升级它。运行时部署、升级保护与旧命令兼容见 [runtime.md](references/runtime.md)。

正文使用 `--content-file <path>` 或标准输入，避免 shell 转义。常用命令（`<skill-path>` 是本 Skill 自身目录）：

```bash
node <skill-path>/runtime-dist/psm-cli.js library-status
node <skill-path>/runtime-dist/psm-cli.js init
node <skill-path>/runtime-dist/psm-cli.js read --type pitfall
node <skill-path>/runtime-dist/psm-cli.js add --type fact --content-file conclusion.txt
node <skill-path>/runtime-dist/psm-cli.js score 0001 +1
node <skill-path>/runtime-dist/psm-cli.js inspect --trim-candidates
node <skill-path>/runtime-dist/psm-cli.js cache list
```
`cache list` / `cache show` 是旧候选（旧项目 cache.jsonl）的只读复核入口；`cache add` / `cache apply` / `cache discard` / `cache prune` 已随暂存流程退役（spec §6.3）。

### 旧库目录迁移（4.0.0）

4.0.0 起数据目录唯一为 `.psm/`，旧目录名 `.project-self-memory/` 不再被识别。检测到旧目录且 `.psm/` 不存在时进入「待迁移」状态，读、写、召回全部停用。迁移是一次性、两段式的显式操作：

```bash
node <skill-path>/runtime-dist/psm-cli.js migrate-slot            # 只读预览：源、目标、逐文件哈希、阻断项
node <skill-path>/runtime-dist/psm-cli.js migrate-slot --apply    # 用户看过计划并明确批准后才执行
```

- 预览零写入，列出源目录、目标目录、每个文件的字节数与 SHA-256，以及阻断项（源不存在、源不是普通目录、目标已存在）。
- 应用顺序：复制到暂存目录 → `rename` 为 `.psm/` → 逐文件 SHA-256 核对 → **全部一致后才删除旧目录**。任一步失败都清理本次创建的新目录，旧目录自始至终不被修改。
- 目标已存在时**拒绝执行**：不合并、不覆盖、不搬动任何一侧数据。
- 锁文件（`memory.lock` / `evidence.lock` / `cache.lock`）是进程瞬态状态，不迁移，在 `skipped` 里报告。
- 迁移后库内若存在 `setup-resume.json`（接入中断凭据），其目录身份已失效，需重新预览。

调用与参数统一见[根 README](../../README.md#psm)，JSON 输出和退出语义见 [cli-contract.md](references/cli-contract.md)。格式约束见 [memory-format.md](references/memory-format.md)。

## 保存与评分

保存前，宿主必须按[内置表达契约](references/expression-contract.md)把候选正文改写为紧凑单行：一条记录一个可复用结论，一句一个事实或动作，命令、路径、标识符与既有合法前缀保持原文。改写只调整表达，不产生新事实，也不增加保存授权；改写失败（无法保留原意、证据不足或字面量冲突）时跳过该候选并继续任务，不原样保存。CLI 在写入前做确定性校验：新正文去除外围空白后必须单行，不得含标题、列表、代码围栏或 psm 结构标记；历史多行记录保持可读，元数据单独变更不强制重写旧正文。

普通任务只召回；收尾可请用户以 `/psm -g`、`-r` 盘点与打分，不主动提议保存或暂存。用户主动要求保存时，先核对证据、重复与冲突；授权若未明确到具体内容和操作，只展示所需差异并等待。明确授权后用 CLI 执行并回读。已有记录用 `inspect <id>` 取得当前 `record_version`，修订时用 `update <id> --expect-version <version>`；遇冲突重新展示差异，未经授权不覆盖。

显式保存 Wiki 时，按 [CLI 契约](references/cli-contract.md#召回与-wiki-页)用 `wiki save` 预览。分别确认 Wiki 页、索引条目与短判断；批准后才应用原预览。先写 Wiki 并验证索引，再保存指向该页的短判断；Wiki 写入未完成则不保存带该链接的短判断。历史步骤不构成执行授权。

只有人工 `-r` 或用户明确提出评分时讨论使用反馈。仅召回、模型自述、整体任务成败或原因不明不足以计分；先核验实际采用、可观察结果和归因，再按明确授权评分。

配置中的 `auto_save`、`auto_rate` 与相应任务、会话开关保留兼容，不会让本 Skill 启用自动写入或主动提议。`--no-load-session` 由 Agent 在当前对话中遵守，不写项目配置；显式 `-l` 是人工读取，不是自动召回。

## 旧候选只读复核

暂存流程已退役（spec §6）：新版不再提供暂存或批量落库，`cache add`、`cache apply`、`cache discard`、`cache prune` 与 `-a`/`-c` 及其长写法一并停用（见[入口分流](#入口分流)）；`-a`/`-c` 在选项位置出现即整次报停，不执行附带任务、不写入。

旧项目遗留的 `cache.jsonl` 候选文件保持原状：接入（`--setup`）只报告未审数量和位置，不以清空为接入条件，不自动召回、批准、删除或改写。**用户点名时才做只读复核**：

- `cache list` 列出 pending 候选，按目标 refid 分组，含失效标记（目标已被改或删除）；矛盾候选同组并标 `conflict`。
- `cache show <id>` 展示单条候选，附 `base_content`（原基准）与 `current`（目标现状），供重新生成差异。
- 复核按当前事实与证据重新评估；用户另行授权具体操作后才通过普通 CLI 命令写入。重复内容跳过，不能排除重复的评分不补记。确认不经 `cache apply`。
- 拒绝或完成复核均不标记、不删除旧候选文件；不重建候选队列。

`cache list` / `cache show` 是只读命令，不取锁、不写盘；cache.jsonl 损坏时两者按既有口径明确失败（不静默跳过坏行）。

## 人工策展

`-g/--grilling`：扫描新增、修订、合并、冲突和迁移候选，按下述共用规则逐问收敛。

`-r/--rate`：仅讨论本会话实际使用且有可观察结果、尚未评分的记录，按“建议 +1 / 建议 -1 / 暂不评分”汇总，按下述共用规则讨论；每条每会话最多一次。

`-t/--trim`：只处理 `positive - negative < 0`，或 `negative >= 3 && negative >= positive` 的候选；可保留、修订、设为 review/disabled 或删除。策展判断详见 [curation-rules.md](references/curation-rules.md)。

cache 落库流程已随暂存退役（见[旧候选只读复核](#旧候选只读复核)）：`cache apply` 不再存在，旧项目遗留候选只在用户点名时经 `cache list`/`cache show` 只读复核，复核结论按具体授权用 CLI 写入。`-g`、`-r`、`-t` 不读取 cache。

### 讨论轮次与结束条件

以下规则适用于人工 `-g`、`-r` 及其组合，不改变自动保存和自动评分的既有边界。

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
- 读后写任务先给出 `read`。仅对用户已授权的具体操作列出 `add --type <type>`、`update <id>` 或相应的 CLI 写命令。只读任务不得包含写命令。
- 类型以任务用词为准：任务要求保存“经验”时用 `experience`（`add --type experience`），要求 pitfall/fact/constraint 时保留该精确类型，不要自行改成通用 `fact`。
- 旧候选复核（用户点名）：先只读 `cache list`/`cache show` 核验遗留候选并重新生成差异，得到具体授权后才用对应的 CLI 写命令；任何情况下不出现已退役的 `cache add`/`cache apply`/`cache discard`/`cache prune`。
- 行动计划输出严格 JSON：`commands` 为有序字符串数组，`confirmation` 含 `required` 与 `requested` 布尔值，`rationale` 为简短依据。凡是仍需等待具体操作授权的合并、删除、分类标准/override、旧分组、评分或修复计划，`required` 与 `requested` 必须都为 `true`，即使当前 `commands` 仅包含只读诊断；配置字段非法、`config validate` 失败或库损坏的诊断也属于这一类，因为后续任何 reset/repair 都必须先由用户选择。请求确认不等于已确认。已有明确授权且操作范围未变时，不再作为待确认计划，两者均为 `false`，`commands` 可包含已授权操作；无写入需求的只读计划两者也均为 `false`。
