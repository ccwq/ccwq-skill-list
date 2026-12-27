# PSM · 项目自记忆

`psm` 把经过筛选的项目结论保存到项目根的 `.psm/`。4.0.0 起数据目录名唯一，不再识别旧目录名 `.project-self-memory/`；检测到旧目录时进入「待迁移」状态，需用 `migrate-slot` 一次性搬迁。

任务通过单文件 CLI 召回相关短记忆。裸 `recall` 默认输出正文纯文本；需要完整结构化数据时显式加 `--json`。普通任务不会主动提议保存或评分。

面向日常使用者的[离线 HTML 使用手册](manual.html)：自然语言请求、候选审核、概念边界与折叠维护说明；参数速查仍以根 README 为准。


## 安装

如只需终端 CLI 或 Memory 查看器，另见 [PSM npm 客户端](../../clients/psm/README.md)。包名 `@ccwq/psm`，无需为 npm 客户端另装 Skill。

从插件市场安装（需先把本仓库加为 marketplace）：

```text
/plugin install psm --marketplace ccwq/ccwq-skill-list
```

或用 skills CLI 安装：

```bash
npx -y skills add https://github.com/ccwq/ccwq-skill-list --agent claude-code --skill psm
```

### 清理旧 MCP 配置

新版不再启动 PSM MCP。升级不会修改已有宿主配置或记忆库。仅在曾单独配置项目级 `psm-local` 时，确认条目确实指向旧 PSM 后再手动移除：

| 客户端 | 清理方式 |
| --- | --- |
| Claude Code | 在项目根执行 `claude mcp remove --scope project psm-local`，只移除项目级条目。 |
| Pi | 在项目根执行 `pi mcp remove psm-local -l`，只移除项目级条目。 |
| Codex | 若还在用 `.codex/psm-mcp.ps1` 或 `.codex/psm-mcp.sh`，改用常规 `codex` 启动；核对旧脚本只服务于 PSM 后可移除。 |

使用新版插件不再注册内置 PSM 服务。其他 MCP 条目无需改动。

## 升级说明

本 Skill、npm 包和运行时产物共用一个版本号，来源是 `skills/psm/SKILL.md` 的 `metadata.version`。升级只改这一处（可用 `scripts/bump-version.py`，它会同步 marketplace.json 的 version）；npm 包打包时核对 `clients/psm/package.json` 的 `version` 与它一致，不一致则中止打包；用 `node clients/psm/scripts/stage.mjs --sync-version` 同步。

2026-12-17 起，本 Skill 的名称、安装入口与调用名统一为 `psm`：技能目录是 `skills/psm/`，插件市场条目名是 `psm`，Codex 用 `$psm`、Claude Code 用 `/psm`、Pi 用 `/skill:psm`（已装 mention-skill 时也可用 `$psm`）调用。

**4.0.0 是破坏性变更**：数据目录名由 `.project-self-memory/` 收敛为唯一的 `.psm/`。既有库需要一次性迁移——先 `migrate-slot` 只读预览计划，确认后 `migrate-slot --apply` 搬迁；校验通过后旧目录才会被删除。升级只需重新安装一次本 Skill，旧目录 `skills/project-self-memory/` 不再是安装入口。

**5.0.1 恢复裸 `recall` 的兼容契约**：沿用 4.0.0 的检索范围、JSON 字段、诊断和 Wiki 读页语义。

**5.0.2 的 `--lean` 只精简输出**：它复用裸命令的检索结果，不再按独立的强命中规则筛掉正文。数据目录、存储格式与 `migrate-slot` 路径不变。

**5.0.3 裸 `recall` 默认交付文本**：裸命令改为输出正文纯文本（逐字复用 `memoryContext`，不做筛选）。完整结构化数据改用显式 `--json`；`--lean` 保留为同义别名。

**5.1.0 根规则改为 `<psm>` 标签块**：`/psm --setup` 写入项目根 `AGENTS.md` 的不再是单行提示句，而是一个 `<psm>…</psm>` 标签块（召回门槛 + 收尾可请用户以 `-g`/`-r` 盘点与打分）。已接入项目重跑 `--setup` 会展示「旧单行句 → 标签块」的替换差异，确认后才替换；块被改动过则按冲突处理，确认前零写入。数据目录、存储格式与 CLI 契约不变。

**5.1.2 库内 `.psm/.gitignore`**：新增库内忽略文件，忽略 `backups/`、`cache.jsonl` 与三个锁文件（`cache.lock`、`memory.lock`、`evidence.lock`）。`init`（含 setup 的 `--no-gitignore` 通道）在缺失时创建、已有则原样保留；`--setup` 为存量有效库补写（`plan` 动作 `library-ignore:create`），不触碰项目根 `.gitignore`；`migrate-slot` 在源库没有该文件时一并生成。库内 `.gitignore` 纳入 `init --dry-run` 目标与中断恢复凭据摘要。数据目录、存储格式与 CLI 契约不变。

**5.1.1 召回触发与命中后行为修正（纯 skill）**：根规则补充「项目内部术语或缩写含义（含『X 是什么』）」信号、Pi `$psm` 显式调用，并要求召回命中后直接作答、不再文本搜索；旧版 `/psm` 提示句与历史 `<psm>` 块纳入可迁移旧版，重跑 `--setup` 展示差异后替换。SKILL.md 说明显式调用可由 `/psm`、`$psm` 或宿主展开本 skill 正文触发，命中（输出含 `[编号][类型]` 记录头）后直接消费结果，不再运行 `grep`/`rg`/`find` 等文本搜索，确需核验只 `read` 已知路径单文件；不得直接读写 `.psm/` 下除 `.psm/wiki/` 外的路径。新增 `scripts/setup.mjs plan/apply` 统一接入入口（`planId` 绑定现场快照；无写入动作时 `plan` 直接报告已接入；`apply` 拒绝缺失 `contentAtPlan` 的批准计划）。不引入任何 hook 或 extension。数据目录、存储格式与 CLI 契约不变。

**5.2.0 根规则注入模板化**：`/psm --setup` 写入的 `<psm>…</psm>` 标签块改由 `assets/psm-inject-tpl.md` 提供（只提取第一个独占成行的标签块，块外说明不注入；`[[var]]` 占位渲染，未定义变量或缺块即报错阻断接入）。移除 `chief-of-staff` 遗留依赖与 `planSetup` 的 `install` 兼容字段（`install` 恒为 null 的历史字段已删除）；普通任务召回门槛同步为「缺上下文信息且项目历史可能实质改变答案或下一步时也可召回」；5.1.2 标签块归档进 `LEGACY_RULE_BLOCKS`，旧项目重跑 `--setup` 可确认替换。数据目录、存储格式与 CLI 契约不变。

**5.2.1 库内 README 命令示例改用 npx**：`--setup` 生成的 `.psm/README.md` 不再写 `<psm-skill-dir>` 占位路径与旧查看器文案，统一给出 `npx @ccwq/psm` 的只读常用命令示例（`preview`、`recall`、`read`、`library-status`、`catalog --by tag`）；模板移除 `hasLegacyViewer` 分支。Skill 面向人的文档（README、runtime 参考）同步改用 npx 写法；`SKILL.md` 给 Agent 的 `node <skill-path>/runtime-dist/psm-cli.js` 指令与 `setup.mjs` 的 node 入口保留。数据目录、存储格式与 CLI 契约不变。

**5.3.1 召回增量召回**：`recall` 支持 `--incremental` 与 `--known <id@version,...>`，并在增量文本输出末尾追加 `NEXT_KNOWN`。候选集、顺序与原文都不变，只改正文交付的重复度：`--incremental` 让记录头带最多 6 位版本标记（`[编号][类型][@版本] 正文`），`--known` 清单内的记录只出 `[编号][类型][REF@版本]` 短引用、仍属命中；编号与版本同时匹配才出短引用，版本已变则重发原文；下一轮原样传递 `NEXT_KNOWN`，换问题不重置，省略清单即清空。`--known` 隐含 `--incremental`，与 `--list`、`--json`、`--wiki-page` 互斥。裸 `recall` 与 `--lean` 输出不变。根规则注入模板同步指向增量召回。数据目录与存储格式不变。


## 快速开始

按任务召回（在目标项目根运行）：

```sh
npx @ccwq/psm recall -- "zgo的证书怎么续签"
```

裸 `recall` 输出正文纯文本：按 `memoryContext` 的原顺序和 `[编号][类型] 原文` 格式交付一次，不附 JSON 包装与审计。需要完整结构化数据时显式加 `--json`（字段范围、检索选择、诊断与读页行为与旧版一致）；`--lean` 是裸命令的同义别名。没有正文时说明没有相关记忆、已跳过、缺库或读取失败。

需要正文时加 `--wiki-page <link>`，并使用同一个查询和模式。CLI 只读核验当前候选；运行参数见[速查](../../README.md#psm)。

```sh
# 默认：正文纯文本
npx @ccwq/psm recall -- "zgo的证书怎么续签"
# 需要结构化数据：完整 JSON 契约
npx @ccwq/psm recall --json -- "zgo的证书怎么续签"
# 缺定位信息时取候选简表：记忆与 Wiki 线索合计至多 5 条，每条至多 60 字符
npx @ccwq/psm recall --list -- "zgo的证书怎么续签"
# 增量召回：记录头带版本标记，正文逐字保留
npx @ccwq/psm recall --incremental -- "zgo的证书怎么续签"
# 增量召回（已知正文仍在上下文）：清单内记录只出 [编号][类型][REF@版本] 短引用；输出末尾的 NEXT_KNOWN 可原样用于下一轮
npx @ccwq/psm recall --known 0001@1a2b3c -- "zgo的证书怎么续签"
# 定向查 Wiki：procedure 查步骤，major-change 核对取代关系
npx @ccwq/psm recall --wiki-need procedure -- "zgo以前怎么排查"
```

增量召回只改正文交付的重复度：候选集、顺序与原文都不变。每次增量文本输出末尾都有 `NEXT_KNOWN: <id@version,...>`，下一轮应原样传递完整清单。`--known` 的每一项是 `<编号>@<版本>`（版本为最多 6 位小写 hex），从召回输出原样复制；只有编号与版本同时匹配才出短引用，版本已变则重发原文；换问题不重置清单，省略清单即清空。增量与 `--list`、`--json`、`--wiki-page` 互斥。参数细节见 [CLI contract](references/cli-contract.md#召回与-wiki-页)。

在目标项目根目录运行 npm 客户端即可；它与 Skill 随附的运行时是同一份实现。运行时的定位规则见 [SKILL.md](SKILL.md#运行时定位)（Codex 装在 `.agents/skills/psm/`，Claude Code 装在 `.claude/skills/psm/`）。

```bash
npx @ccwq/psm library-status
npx @ccwq/psm init
npx @ccwq/psm config validate
npx @ccwq/psm validate
npx @ccwq/psm read
```

`library-status` 是只读的库状态查询：目录不存在或为空时报「未使用项目记忆」，库不完整或损坏时报出失败点。普通任务不自动建库——`init` 是显式接入手段。

显式接入（`/psm --setup`）使用统一入口，零临时脚本：

```bash
node <skill-path>/scripts/setup.mjs plan --project-root <项目根>
node <skill-path>/scripts/setup.mjs apply --project-root <项目根> --plan-id <planId>
```

`plan` 只读输出待写入动作与 `planId`；全部动作已是 `reuse` / `skip` 时直接报告已接入，无需 `apply`。`apply` 必须带用户确认时看到的 `planId`，现场漂移会拒绝执行。

常用人工操作：

```bash
npx @ccwq/psm add --type fact --content-file conclusion.txt
npx @ccwq/psm score 0001 +1
npx @ccwq/psm evidence inspect --record-id 0001
npx @ccwq/psm cache list
```

运行时是自包含单文件：Node 22+，无第三方依赖，不依赖相邻源码、参考文档或 `node_modules` 目录。源码入口 `scripts/memory.mjs` 是同一份实现的薄兼容层，供宿主适配器与源码调试使用。

skill 安装位置与项目记忆库位置互相独立：不需要在每个项目里再装一份 skill。运行时定位与降级规则见 [SKILL.md](SKILL.md#运行时定位)。

Skill 层的显式调用：Codex 用 `$psm`，Claude Code 用 `/psm`，Pi 用 `/skill:psm`（已装 mention-skill 时也可用 `$psm`）。

```text
$psm --setup # 显式接入项目记忆库
$psm -g      # 盘点经验
$psm -r      # 评价本次用过的记忆
$psm -t      # 清理过时结论
$psm -l      # 显式读取
```

[查看调用与参数](../../README.md#psm)。JSON 输出和退出语义见 [CLI contract](references/cli-contract.md)。

必须通过 CLI 或查看器读写活动文件。分类标准也由 CLI 显式应用；人工可编辑独立计划文件，不直接修改 `.psm/` 内的文件。

人工浏览或修改正文/类型/状态时，启动统一预览：

```bash
npx @ccwq/psm preview
```

它只监听 127.0.0.1 并输出带 `#token=` 的地址，并自动用系统默认浏览器打开。关闭自动打开等启动参数见[根 README](../../README.md#psm)。写入与 CLI 共用锁、备份与乐观并发。查看器不再提供暂存区（spec §6.1）；旧项目遗留候选经快照 cache 节只读可见，不提供落库、丢弃或清理操作。HTTP 契约与安全模型见 [viewer.md](references/viewer.md)。

只有需要项目独立运行时才部署一个运行时副本到项目：

```bash
npx @ccwq/psm runtime install
```

部署只落 `.psm/psm-cli.js` 一个文件，不复制 skill 指令、参考文档或源码模块。已有旧独立查看器 `view-memoery.js` 保留原样、仍可自行运行。运行时部署、升级保护与旧命令兼容见 [runtime.md](references/runtime.md)。

## 它如何工作

```text
memory.md（记忆正文）
        +
evidence.jsonl（无正文的证据收据）
        +
cache.jsonl（跨会话待处理候选）
        ↓
MemorySession
        ↓
相关性 → 可信度/新鲜度 → 多样性 → token 预算
        ↓
最终 Agent payload
```

- `memory.md` 保存人可读的记忆正文和稳定记录 ID。
- `evidence.jsonl` 是只追加的审计账本。它保存评分和使用结果，不保存记忆正文或自由文本证据。
- `cache.jsonl` 是旧版暂存流程的遗留文件（已退役，由 `.psm/.gitignore` 忽略）。新版不再写入或清理它；旧项目遗留候选由用户点名后经 `cache list`/`cache show` 只读复核，确认走新版收尾流程。
- `recall` 是普通任务的只读召回入口，按相关性和预算选择短记忆及按需 Wiki 线索。
- 可选 `tags.json` 提供项目自己的分类标准；读取时从正文派生多标签，不修改正文、记录版本或评分证据。

## 旧候选只读复核（cache）

暂存流程已退役：新版不提供暂存或批量落库，`cache add`/`cache apply`/`cache discard`/`cache prune` 与 `-a`/`-c` 及其长写法全部停用（见 [SKILL.md](SKILL.md#入口分流)）。用户主动要求并授权具体内容后才用 CLI 写入；不会在普通任务收尾主动提议。

旧项目遗留的 `cache.jsonl` 保持原状：接入只报告未审数量和位置，不以清空为接入条件。用户点名时用 `cache list`/`cache show` 只读复核（含失效标记与「原正文 vs 现状」对照），按当前证据重新评估并走新版收尾确认；重复内容跳过，不能排除重复的评分不补记。复核或拒绝都不标记、不删除旧候选，不重建队列。详见 [SKILL.md](SKILL.md#旧候选只读复核)。

## 可选主题标签

新分类使用标签，已有 `group` 保持兼容，不自动迁移。每条记忆可有多个标签；分类标准缺失不影响记忆读写、自动加载或评分。

- 零配置识别正文行首 `[key=value]`，也支持 `[key=v1,v2]` 拆出多个标签；缺少或空白 `tags.json` 时仍生效。
- 项目 taxonomy 用 `any`/`all` 关键词规则匹配正文，采用大小写不敏感的字面量子串，不支持正则或词边界保证；应选精确项目词。人工通过 override 修正单条记忆，每条最多 8 个标签。
- `tags suggest` 只输出已有前缀与重复标识词的词频候选，不是 AI 分类，不联网，也不自动采纳。人工审核其 `taxonomy` 对象，补充项目规则后再显式应用；分类标准与 override 写入都需针对具体操作授权，自动保存和评分不会修改它们。
- 标签参与只读筛选与归因观测，**不参与检索 rank 排序**（本规格冻结语义）；无标签记录不因此被过滤，零相关记录不能仅靠标签入选，多样性仍按旧 `group` 分桶。
- 查看器支持多选标签任一匹配、按首标签分组，标签只读；标签文件损坏仅关闭全部标签并报告 warning，不让正常库进入只读模式。

格式、排序、降级与持久化边界见 [memory-format.md](references/memory-format.md)；调用示例与参数统一见[根 README](../../README.md#psm)，输出见 [CLI contract](references/cli-contract.md)。

## 四类 ID

| 字段 | 含义 | 示例 |
| --- | --- | --- |
| `record_id` | 一条记忆的稳定编号；内容更新后仍不变 | `0001` |
| `record_version` | `id`、类型、状态、分组和正文的 SHA-256 指纹；内容变更会得到新版本 | `a1b2…`（64 位） |
| `task_id` | 产生证据的任务编号；宿主可传入，未传入时按任务上下文稳定生成 | `task-8f…` |
| `event_id` | 一张证据收据的唯一键 | `auto-8f…`、`manual-UUID` |

自动事件 ID 由以下字段稳定生成：

`task_id + record_id + record_version + kind + source`

同一任务重试会得到相同 ID。审计账本返回 `duplicate`，不重复计分。

手工 CLI 操作默认生成新的 `manual-UUID`；需要重放同一次手工操作时，可显式传入相同 `--event-id`。

## 评分不是单纯计数

旧接口仍可读取 `positive`、`negative` 和 `last_scored_at`。这些字段由审计账本计算，不再是原始事实来源。

支持的事件包括人工正负反馈、直接应用成功/失败、仍然有效、迁移、投影修复和合并谱系。事件绑定记录版本：旧正文的成功历史不会自动转移到新正文。

自动正向证据必须同时满足：

1. 记录已由当前 `MemorySession` 加载；
2. `task_id` 等于当前任务；
3. `record_version` 等于当前加载版本；
4. 宿主确认记忆被直接采用且具有直接结果。

无法直接归因的失败不产生投票候选，既不自动扣分也不落库；这类结果留在会话里，进入 `-r` 讨论。Agent 自述的 evidence 或 conclusion 不能触发自动评分或自动保存。

## 上下文控制

自动加载不再等于 `read --all`。推荐的 `relevant` 模式按下面顺序选择：

1. 校验配置、记忆库和审计账本。
   任一项无法确认有效时，停止自动加载。
2. 排除 `review` 和 `disabled`；
3. 根据任务关键词、类型和旧分组计算基础相关性；标签仅作只读归因观测，不增加排序权重；
4. 应用可信度和新鲜度条件；
5. 排序并限制单一分组占用；
6. 在 `max_records` 与 `max_context_tokens` 内截断；
7. 生成不含正文的筛选审计记录（selection audit）。

`auto_load: false` 优先级最高：不会读取记忆正文，也不会将 sentinel 或其他记忆内容放入最终 payload。

`all` 只用于显式维护或诊断。普通任务使用 `relevant`。

配置缺失、非法或损坏时，不得静默回退到 `all`。

## 参考宿主接口（开发者）

`MemorySession` 是供自定义集成使用的参考接口，不是 Skill 或 npm 的执行入口。自定义宿主可以为任务调用 `beginTask()` 与 `endTask()`；使用反馈仍需可信的直接采用和可归因证据，候选预览不等于写入授权。细节与可运行示例见 [Reference host adapter](references/reference-host.md)。

## 安装与验证

测试覆盖以下范围：

- 源目录入口与安装副本的 Junction 入口。
- 审计账本的幂等性和记录版本绑定。
- 自动行为开关与 token 预算。
- 安装隔离与运行时基准测试。

必须在一次性副本中验证安装。不得把以下运行产物写回源 Skill 目录：

- `.psm` 与 `.agents`。
- lockfile 与 PID 文件。
- port 与 stream 文件。

具体流程见 [Disposable-copy 安装卫生](references/install-hygiene.md)。

## 设计边界

- 不自动删除、合并、改写正文或改变记录状态。
- 新写入的正文必须符合单行契约（宿主按[内置表达契约](references/expression-contract.md)改写，CLI 确定性校验）；历史多行记录保持可读，不迁移、不批量改写。
- 每个计量会话首次成功交付非空记忆时估算 token；严格大于 37,000 时发出非阻断提醒，任务继续，提醒不是整理授权。
- 不把高分当作当前真相；历史记忆仍需要现场验证。
- 不在第一版引入向量库、远程 embedding 或云端同步。
- 不试图 sandbox 整个 Agent；真实宿主仍需管理它授予的能力。

