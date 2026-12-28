# CLI contract

入口：`node <skill-path>/runtime-dist/psm-cli.js <command> [options]`，或 npm 包的 `npx @ccwq/psm <command> [options]`。npm 包内的运行时是本 Skill 的同一份产物，打包时从 Skill 复制，因此两者行为一致。

`<skill-path>` 是本 Skill 自身目录（`SKILL.md` 所在处），与当前工作目录无关；操作哪个项目的记忆库由 `--project-root`、运行时绑定（运行时落在某项目的 `.psm/` 内）或当前工作目录决定，优先级依次递减。源码入口 `scripts/memory.mjs` 是同一份实现的薄兼容层，行为一致。

npm 客户端的 `--view-memory` 等同 `preview`。其参数见[根 README](../../../README.md#psm)。

成功退出 0；参数、格式或安全拒绝退出 1 并输出 `PSM_ERROR:`。维护读取输出稳定 JSON；普通 `read` 输出人读 Markdown。调用示例与参数的唯一维护处是[根 README](../../../README.md#psm)，本页定义命令行为与输出。

| 命令族 | 命令 |
|---|---|
| 初始化 | `init`, `validate`, `diagnose` |
| 库状态 | `library-status` |
| 读取 | `recall`, `read`, `catalog`, `inspect` |
| Wiki 写入 | `wiki save`（先预览，再显式应用） |
| 主题标签 | `tags show`, `tags suggest`, `tags apply`, `tags set`, `tags stats` |
| CRUD | `add`, `update`, `status`, `delete` |
| 评分 | `score`, `score-reset`, `score-repair` |
| 缓存（旧候选只读复核） | `cache list`, `cache show`；`cache add`, `cache discard`, `cache apply`, `cache prune` 已退役（退出 1，未执行） |
| 生命周期 | `merge`（keep 必须较早）, `groups show|apply|rename|move`, `migrate-slot`, `migrate-schema` |
| 配置 | `config show|validate|set|reset|repair` |
| 预览 | `preview` |
| 项目运行时 | `runtime install`, `runtime status`, `runtime update` |
| 旧查看器（已弃用） | `viewer status`（只读兼容）, `viewer install`, `viewer update`（退出 1，未执行） |

## 召回与 Wiki 页

`recall` 不建库、不写入。召回输出有三种形态：默认（正文纯文本）、`--json`（旧 JSON 契约）、`--list`（候选简表）。

**默认输出（正文纯文本）**：裸 `recall` 逐字交付 `memoryContext` 的全文和顺序（`[编号][类型] 原文`），后接必要 Wiki 候选、索引与取代线索。使用与 `--json` 相同的检索范围与配置预算，不增加条数或字数门槛。`--lean` 是裸命令的同义别名。无正文时区分未选中、已跳过、缺库和读取失败。可与 `--wiki-page` 同用：文本默认返回页正文合并「不构成执行授权」提示。

**`--json`（旧 JSON 契约）**：显式加 `--json` 输出旧版 JSON，字段范围、检索选择、诊断与读页行为与 4.x 一致（`status`、`command`、`query`、`wikiNeed`、`library`、`memoryContext`、`selectionAudit`、`wiki`）。该模式下「零命中回退最多三个索引候选」是旧语义（见 [Wiki 召回](wiki-recall.md)）。`--json` 与 `--lean` 互斥。

**`--list`（候选简表）**：在 `--` 前显式加 `--list`，输出候选线索而不是正文：记忆线索 `[编号] 摘要` 与 Wiki 线索 `Wiki <link> <标题>` 合计至多 5 条，每条至多 60 个 Unicode 码点并以 `…` 标明省略；Wiki 候选与记忆候选共享 5 条上限，记忆不得挤掉已请求的有效 Wiki 线索。`--list` 单独用于定位，与 `--json`、`--lean`、`--wiki-page` 互斥，同时出现即整次报停。

**增量召回（`--incremental` / `--known`）**：只改变正文交付的重复度，不改变候选集、排序或原文。

- `--incremental`：与裸命令同一批候选与顺序，记录头加版本标记。首次交付 `[编号][类型][@版本] 正文`，正文逐字保留；文本输出末尾追加 `NEXT_KNOWN: <id@version,...>`。
- `--known <id@version,...>`：逗号分隔、无空白的清单，声明「这些记录的完整正文仍在上下文里」。清单内的记录在本轮命中时只输出 `[编号][类型][REF@版本]` 短引用，不重复正文，但仍属命中。`--known` 隐含 `--incremental`，可与 `--incremental` 同时写。
- 只解析输出**最后一行**的 `NEXT_KNOWN`，它是增量而非完整替换值：仅列本次实际交付全文的新增或变更项，按命中顺序排列，不回显 REF 或未命中的旧项。全 REF、零命中或无正文时为 `NEXT_KNOWN:`，表示没有新增项。
- 每项为 `<编号>@<版本>`：编号沿用输出（4 位数字，或无前导零的 5 位及以上）；版本为项目根、编号、类型和正文摘要的前 3 个 Base64URL 字符（`[A-Za-z0-9_-]`，区分大小写）。仅为 18 位短提示，存在同编号版本碰撞可能，不可替代写入校验的 `record_version`。重复编号、重复选项、空值、旧 6/16 位版本均非法，不可手动截短。
- 只有**编号与版本同时匹配**才出 REF。下轮以原 `--known` 为底，按编号合并末行：同号替换，新增追加，空增量保留。跨问题累计至上下文失效；只保留同项目完整可见的正文，摘要或孤立 REF 不算。Compact、分叉、换项目、疑似陈旧或不确定时重新开始。CLI 不保存会话状态。
- 省略 `--known` 即为清空清单：全部记录按完整正文交付。清单不可靠时省略 `--known`，只用 `--incremental`；清单格式非法导致 CLI 报参数错时，改用不带清单的 `--incremental` 重试。
- 互斥：与 `--list`、`--json`、`--wiki-page` 互斥。兼容：`--lean`、`--wiki-need`、`--no-load`。
- 裸 `recall` 与 `--lean` 的输出不变；`--json` 不追加文本 marker。

`--json`、`--lean`、`--list`、`--incremental` 与 `--known` 是 CLI 输出入口，不是新的 Skill 斜杠命令参数。`--lean` 与裸命令同义，保留为兼容别名。

**Wiki 定向**：默认 `short` 在裸命令与 `--lean` 下均保留零命中回退。用 `--wiki-need procedure` 查步骤，或用 `major-change` 核对取代关系。需要正文时用同一项目、查询与模式加 `--wiki-page <link>` 读取；JSON 模式返回带 `executionAuthorized: false` 的读页对象，`--lean` 返回指定页正文和不授权执行的提示。候选资格与读取边界见 [Wiki 召回](wiki-recall.md)。

**旧脚本迁移**：既有 JSON 消费方（外部脚本、宿主适配器、自建工具）需在调用时显式加 `--json`；裸 `recall` 现在默认交付文本。要精简首轮时直接用裸命令，不要先把详细 JSON 送入模型再过滤。`--` 之后的选项样文本只作查询，不当选项解析。

`read` 仍是显式读取，不受任务的相关性筛选限制。CLI 每次独立运行，不累计会话级 token 提醒。

`wiki save` 接受 UTF-8 JSON 提案：`{"path":"procedure.md","content":"# 已验证步骤\n…","evidence":"可核验的来源","indexUpdates":[{"path":"index.md","snippet":"- [步骤](procedure.md) — 适用环境"}]}`。页路径相对固定 Wiki 根，索引只允许操作 `index.md`。`indexUpdates` 按整行追加缺失条目，兼容多行片段。预览零写入；`ready` 返回提案和 `revision`，`already-done` 无需再写，`conflict` 不覆盖不同正文。获得具体授权后，以同份提案和 `revision` 显式应用；失配拒绝，正文已写但索引未完成时报告 `partial-failure`，不得当作保存成功。写入不改变短记忆或证据账本。

提案可另带两个字段（主题整理用）：

- `op`：`create`（默认，新建页）或 `update`（定点更新既有页正文，用于修旧引用、补正文）。`update` 的目标必须已存在，否则预览报 `conflict`；不支持物理删除，去重与清理走「改写正文 + 索引定点修补」。
- `indexRemovals`：数组，元素是 `{"snippet":"- [步骤](procedure.md)","keep":1}`；`snippet` 也可以直接写成字符串（等价于 `keep: 1`）。按**整行**判定（去首尾空白后完全相同），不按子串：同前缀但用途不同的行、片段之外的行一律保留。`keep` 是该整行保留的份数，必须是非负整数：`keep: 1` 仅对字面相同的重复行去重（保留第一份）。若只是语义相近而标点等不同，核实用途后仅对获准移除的变体指定 `keep: 0`。`keep: 0` 用于把旧引用条目整行移除（该行全部移除）。片段必须是单行非空字符串。

`update` 与 `indexRemovals` 同样受预览与版本保护：

- `revision` 绑定提案与现场正文；提案动索引时另绑现场索引全文——预览到应用之间索引被改过即 `PSM_CONFLICT`，不按旧现场删行。没有索引动作时索引不参与绑定，也一个字节都不动（不重排、不补末尾换行）。
- 一次提案只做**一次原子提交**：授权的追加与定点修补同批落盘（临时文件 + rename），写后回读核对。索引总体积上限 64 KiB，超限整次拒绝，索引保持原样。
- 索引写入前预检：`index.md` 不是符号链接（不得经链接绕写真页），页目标同样不是链接；读取索引只有「确实不存在」算不存在，其它读取错误整次拒绝，不在读不出来的内容上覆盖。
- 提案自相矛盾时在预览就拒绝：同一索引行既要追加、又要 `keep: 0` 整行移除，执行结果取决于顺序，不猜顺序。
- 索引追加对 `create` 必填，对 `update` 可选（只补索引时不重写正文）。

### Wiki 历史与来源

以下是 PSM 的内置写作规则。新建、更新或整理 `.psm/wiki/` 时，在生成提案前核对。规则约束正文和索引，不新增 CLI 必填字段。

- 一页一事。先查 `index.md` 和相关页，优先补已有主题。每页用链接和同行摘要入索引，沿用已有分类；相关页互链。反向链接、其他页和索引的变动分别列入预览，不为分组重排索引。
- 每条新结论写明事实发生或核验日期及来源；同一时点的多条结论可共用日期标题。代码事实注明 `仓库@commit`；未提交时注明核验日期和工作树状态，不把改动归给 HEAD。只引用可核对的来源，不复制会话、工单或原始报告，不改来源。证据不足就标明缺口，不补造历史。
- 结论变更时保留原说法与适用范围，追加有日期的新结论和依据，标明旧结论何时失效。同页指明新条目；跨页用 `被 [新方案](new-plan.md) 取代`，让重大变更召回识别。只有核实取代关系才这样标注；冲突未解则并列证据，不按日期决定谁对。

## 库状态与门禁

`library-status` 是只读命令，任何时候都可执行：只读取已存在的文件，不创建目录、不写文件、不补缺、不重置。输出 JSON：

| 字段 | 说明 |
|---|---|
| `state` | `missing`（目录不存在或完全为空）/ `half_initialized` / `corrupt` / `valid` |
| `label` | 状态中文名：缺库 / 半初始化 / 核心损坏 / 有效库 |
| `writable` | 仅 `valid` 为 `true`；其余状态的写操作一律被拒绝 |
| `failure_point` | 核心损坏时的失败点：配置 / 正文 / 证据账本 / 目录 |
| `reasons` | 判定依据，逐条说明缺什么、坏在哪 |
| `missing_files` | 缺少的必要文件（`config.yaml`、`memory.md`、`evidence.jsonl`） |
| `unknown_entries` | 库目录里来源不明的条目 |
| `tags_enabled` / `tags_diagnostics` | 标签是否可用与降级诊断；仅标签异常时 `tags_enabled` 为 `false`，不改变 `state` |
| `notice` / `next_step` | 用户可见说明与下一步动作 |

门禁行为：

- 读路径按状态降级。缺库时 `read` 输出 `PSM_LIBRARY_MISSING: <notice>` 并退出 0——任务独立继续，不猜测历史结论。半初始化与核心损坏下 `read` 退出 1，给出只读诊断或失败点。`validate`、`catalog`、`inspect` 在非有效库上退出 1，不创建任何文件。
- 写路径（`add`、`update`、`status`、`delete`、`score`、`merge`、`groups`、`evidence`、`cache`、`config set`）在缺库、半初始化、损坏库上全部拒绝：退出 1，输出 `PSM_ERROR:` 并说明停用范围与接入方法。拒绝发生在任何落盘动作之前，不留部分提交。
- 显式维护命令（`config set`、`config reset`、`config repair`）额外要求库已存在：它们不随命令顺带建库。
- 写前复核：真正落盘的入口在写前重新判定状态。库在检查之后被替换或损坏时拒绝写入，正文与账本保持原样。
- `init` 是显式接入手段：缺库时建库，半初始化时补齐缺失文件，核心损坏时拒绝，不重置。
- `init` 另有两个 setup 流程专用开关（供 `scripts/setup-runner.mjs` 内部使用，非斜杠/宿主参数）：`--dry-run` 零写入输出拟创建文件的内容与 SHA-256 摘要（含 5.1.2 起的 `.gitignore`；setup 凭据的预期摘要来源）；`--no-gitignore` 只建必要库文件（含库内 `.psm/.gitignore`）、不增删项目根 `.gitignore`（spec §3.4）。
- `diagnose` 的 JSON 增加 `library_state` 与 `library_reasons`；`write_safe` 仅在库状态为 `valid` 且无其它错误时为 `true`。

宿主（`MemorySession`）在每次任务开始时先跑一次 `library-status`：缺库时发一条 `library` audit 事件并关掉自动读、自动存、自动评分（任务继续），半初始化与核心损坏时同样停用并置 `failClosed`。payload 上的 `library` 字段携带本次探测到的状态。宿主接入细节见 [reference-host.md](reference-host.md)。

## cache 旧候选只读复核（暂存已退役）

暂存流程已整体退役（spec §6）：`cache add`、`cache apply`、`cache discard`、`cache prune` 一律退出 1，输出 `PSM_ERROR:` 报停并给出新版用法（收尾确认直写与只读复核指引）；报停发生在任何读库、取锁、写盘之前，旧候选文件字节不变。skill 层 `-a`/`--stage-candidate`、`--cache-write` 在选项位置整次报停（见入口分流），不转换成直接写入或任务；短名 `-c` 已复用为主题盘点 `-c/--compile`。

保留的只读命令（旧项目遗留 `cache.jsonl` 的复核入口，用户点名才用）：

- `cache list`：列出 pending 候选，按目标 refid 分组；返回 `{version, count, warning, groups}`，每组含 `key`、`kind`（`new`/`target`/`stale`）、`refid`、`stale`、`conflict`、`entries` 与目标记录的 `current` 快照。`conflict` 表示该组存在互相矛盾的候选。pending 超过 20 条时给出非阻断 warning（同时写入 stderr）。零写入、不取锁。
- `cache show <id>`：返回单条候选，附带 `current` 快照（目标记录当前正文与版本）与 `base_content`（原基准正文），供展示「原正文 vs 现状」diff 与失效对照。零写入、不取锁。

条目模型（历史格式，仍按原样解析识别）：`event_id`（32 位 hex 幂等键）、`type`（`add`/`update`/`delete`/`+1`/`-1`）、`target_refid`、`target_record_version`（失效判定基线）、`base_content`、`payload`（`{content, record_type, group}`）、`evidence`（`{reason, observation, event_id, kind, observed_at}`）、`source`、`created_at`、`processed_at`、`status`。持久 `status` 只有 `pending`/`applied`/`discarded`；`stale` 是读时派生态，不落盘。

失效判定是读时派生：目标记录的 `record_version` 与条目暂存时的 `target_record_version` 不一致（或目标已被删除）即视为失效，`cache list` 归入 stale 组并附现状对照。解析失败（坏行、重复 id）整体拒绝：退出 1 并给出行号，不静默跳过、不丢证据。

经复核的结论如需写入，由用户另行授权具体内容及操作，再走普通 CLI 写命令；`cache` 不提供落库入口。复核或拒绝都不标记、不删除旧候选文件；`cache.jsonl` 损坏不阻断记忆库其他功能。

## 标签读取与输出

- `tags` 未指定子命令时等同 `show`。`show` 返回 `{taxonomy, diagnostics, enabled}`，taxonomy 是规范化后的完整分类标准。
- `suggest` 返回 `{taxonomy, candidates, truncated_tags, total_records, covered_records, uncovered_ids}`。它扫描所有记录（含非 active），合并现有规则、overrides 与内置前缀生成最多 256 项的 taxonomy；超额数量写入 `truncated_tags`。词频候选是跨至少 2 条记录重复、排除内置停用词的英文标识词，按频次降序、同频词典序排列，最多 32 项，每项为 `{term, record_count}`。候选词不会自动变成规则。
- `suggest` 的覆盖统计针对返回的合并提案；已有规则与 overrides 保留。人工审核并编辑返回的 `taxonomy` 对象作为应用计划，不把整个提案直接应用。该命令不是 AI 分类、不联网、不自动采纳提案。
- `stats` 返回 `{total_records, tagged_records, tags, diagnostics}`，统计所有记录，`tags` 为 `{name, count}[]`，按标签名英文词典序排列。
- `catalog`：默认保持旧分组目录数组输出；无旧分组时向 stderr 输出 `mode=group`、`group_count=0` 和下一步命令 `catalog --by tag`。
- `read` 的显式多标签条件采用精确匹配、任一命中，与其他读取条件取交集；默认无标签条件时不排除未标记记录。输出仍为既有人读 Markdown，不增加标签元数据行。
- `inspect` 在既有 JSON 记录上附带派生的 `tags` 数组；`read`、`catalog`、`inspect` 和标签只读命令均不修改正文、账本或 taxonomy。

文件缺失或空白时 `enabled: true`，空 taxonomy 仍启用内置 `[key=value]` / `[key=v1,v2]` 规则。文件非法或读取失败时 `enabled: false`，所有记录标签为空，包括内置前缀；`diagnostics` 为 warning，不使普通记忆操作失败。`diagnose` 的 `tags` 字段报告同类诊断，不因标签错误改变 `write_safe`；普通 `read`/`inspect`/`catalog` 不单独输出标签 warning。详细 schema 与规则见 [memory-format.md](memory-format.md)。

## 新正文单行契约与错误行为

提供**新正文**的入口（`add`、显式 `update`、`merge`、收尾确认直写、查看器 PATCH）在写入前经过确定性校验：去除首尾空白后必须单行，不得以标题、列表或代码围栏开头，不得包含 psm 结构标记。文本文件末尾的单个换行会被去除。历史多行正文的读取不受影响；与磁盘一致的 no-op 重提交、纯元数据变更（`status`、`score`、`tags`、`groups`）不触发校验。

- 校验失败时退出 1，错误带 `PSM_CONTRACT` 前缀并列出可定位原因；发生在任何持久化副作用（含账本追加）之前，不留部分提交。
- `migrate-slot` 不整体失败：复制或校验任一步出错都整体回滚，旧目录原封不动。
- 查看器 PATCH 的同一校验返回 400 `error: "CONTRACT"`，磁盘不变；重提交记录自身正文（即使多行）仍然合法，用于元数据维护。
- CLI 不做语义改写；宿主按 [expression-contract.md](expression-contract.md) 在调用前完成 STE 改写，改写失败时跳过候选而不是原样保存。

## MemorySession 结束结果

暂存退役后（工单10），`MemorySession.endTask()` 不再产出 `staged`/`next_action: cache apply` 形态的候选队列结果：内容与反馈都走 `savePreview`/`ratePreview` 收尾预览勾选直写；宿主不得把预览报告为已写入记忆库或 evidence ledger。



`MemorySession`（不是原始 CLI）在每个计量会话首次成功交付非空上下文时，对最终 `memoryContext` 全文估算一次 token（UTF-16 长度 ÷ 3 向上取整，算法标识 `utf16-length-div-3-ceil`）。估算严格大于 37,000（十进制）时，audit 通道发出 `action: "recall-usage"`、`outcome: "warning"` 事件，payload 附带 `recallUsage` 结构化结果（`checked`、`estimated_tokens`、`exceeded`、`threshold`、`algorithm`、`warning.message`）。提醒正文包含估算值、37,000 阈值、「压缩或复盘记忆」建议与「当前任务继续」含义；不含任何记忆正文。空召回、`auto_load` 关闭、加载失败不消耗检查机会；多任务宿主用共享 `recallState` 界定同一计量会话。原始 `read` 保持只读输出契约，不增加会话提醒。

## 标签显式写入

- `apply` 校验完整 taxonomy 计划，拒绝未知记录 ID 的 override，替换分类标准（不是与旧标准合并）。可用合法计划显式修复损坏的标签文件。
- `set` 要求记录存在，按逗号列表更新已有 override：本次添加会撤销旧移除，本次移除会撤销旧添加；同一标签同时出现在本次添加和移除时，最终派生仍由移除优先。损坏的 taxonomy 必须先经 `apply` 修复。
- 两者返回 `{applied: boolean}`，`false` 表示规范化后的目标字节与已有文件相同。计划或输入非法时退出 1，不落盘。
- 两者需具体操作的人工授权，检查库可写后共用 `memory.lock`，原子替换并拒绝覆盖符号链接。不序列化 `memory.md`，不追加 evidence，不改变 `record_version`；自动保存与评分不调用它们。

## 旧分组、迁移与旧查看器

新分类推荐标签；旧 `group` 保持解析、序列化与哈希兼容，不自动迁移。`groups apply` 计划须含非空 `group_dimension`、完整 `groups`、完整 `assignments`（每个现存记录为 group ID 或 null），且不可删除已有稳定 group ID。

`migrate-slot` 默认只读预览（源、目标、逐文件 SHA-256、阻断项）；`--apply` 先复制、逐文件核对一致后才删除旧目录，任一步失败都回滚且旧目录原封不动。5.1.2 起源库没有 `.psm/.gitignore` 时迁移会生成标准内容（预览中该条目标记 `generated`，应用结果记 `generated_files`）；源已有则原样搬迁。`migrate-schema` 在 v1 输出“无可迁移前版”，未知/未来版本拒绝。

`viewer` 命令族已弃用。`viewer status` 保持只读兼容，输出既有 `{exists, official, up_to_date}` 字段并附 `deprecated` 与 `diagnostics`；官方识别只依据已知旧查看器产物哈希，无法识别时如实报告。`viewer install` 与 `viewer update` 退出 1，明确说明未执行旧查看器部署或更新，并指向统一 `preview` 与可选的 `runtime install`。旧产物 `view-memoery.js` 原字节保留、仍可自行运行，不会自动获得新功能。

统一预览与运行时部署契约见 [runtime.md](runtime.md)；旧查看器的 HTTP 契约与安全模型见 [viewer.md](viewer.md)。
