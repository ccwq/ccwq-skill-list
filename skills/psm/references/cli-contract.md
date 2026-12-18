# CLI contract

入口：`node <skill-path>/runtime-dist/psm-cli.js <command> [options]`。`<skill-path>` 是本 Skill 自身目录（`SKILL.md` 所在处），与当前工作目录无关；操作哪个项目的记忆库由 `--project-root`、运行时绑定（运行时落在某项目的 `.project-self-memory/` 内）或当前工作目录决定，优先级依次递减。源码入口 `scripts/memory.mjs` 是同一份实现的薄兼容层，行为一致。

成功退出 0；参数、格式或安全拒绝退出 1 并输出 `PSM_ERROR:`。维护读取输出稳定 JSON；普通 `read` 输出人读 Markdown。调用示例与参数的唯一维护处是[根 README](../../../README.md#psm)，本页定义命令行为与输出。

| 命令族 | 命令 |
|---|---|
| 初始化 | `init`, `validate`, `diagnose` |
| 库状态 | `library-status` |
| 读取 | `read`, `catalog`, `inspect` |
| 主题标签 | `tags show`, `tags suggest`, `tags apply`, `tags set`, `tags stats` |
| CRUD | `add`, `update`, `status`, `delete` |
| 评分 | `score`, `score-reset`, `score-repair` |
| 缓存 | `cache add`, `cache list`, `cache show`, `cache discard`, `cache apply`, `cache prune` |
| 生命周期 | `merge`（keep 必须较早）, `groups show|apply|rename|move`, `legacy scan|migrate`, `migrate-schema` |
| 配置 | `config show|validate|set|reset|repair` |
| 预览 | `preview` |
| 项目运行时 | `runtime install`, `runtime status`, `runtime update` |
| 旧查看器（已弃用） | `viewer status`（只读兼容）, `viewer install`, `viewer update`（退出 1，未执行） |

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
- 写路径（`add`、`update`、`status`、`delete`、`score`、`merge`、`groups`、`legacy migrate`、`evidence`、`cache`、`config set`）在缺库、半初始化、损坏库上全部拒绝：退出 1，输出 `PSM_ERROR:` 并说明停用范围与接入方法。拒绝发生在任何落盘动作之前，不留部分提交。
- 显式维护命令（`config set`、`config reset`、`config repair`）额外要求库已存在：它们不随命令顺带建库。
- 写前复核：真正落盘的入口在写前重新判定状态。库在检查之后被替换或损坏时拒绝写入，正文与账本保持原样。
- `init` 是显式接入手段：缺库时建库，半初始化时补齐缺失文件，核心损坏时拒绝，不重置。
- `init` 另有两个 setup 流程专用开关（供 `scripts/setup-runner.mjs` 内部使用，非斜杠/宿主参数）：`--dry-run` 零写入输出拟创建文件的内容与 SHA-256 摘要（setup 凭据的预期摘要来源）；`--no-gitignore` 只建必要库文件、不增删项目根 `.gitignore`（spec §3.4）。
- `diagnose` 的 JSON 增加 `library_state` 与 `library_reasons`；`write_safe` 仅在库状态为 `valid` 且无其它错误时为 `true`。

宿主（`MemorySession`）在每次任务开始时先跑一次 `library-status`：缺库时发一条 `library` audit 事件并关掉自动读、自动存、自动评分（任务继续），半初始化与核心损坏时同样停用并置 `failClosed`。payload 上的 `library` 字段携带本次探测到的状态。宿主接入细节见 [reference-host.md](reference-host.md)。

## cache 暂存区（自动流程的唯一去处）

自动保存与自动评分只写 `.project-self-memory/cache.jsonl`（跨会话暂存区），不直接写 `memory.md` 或 `evidence.jsonl`。候选进入记忆库的唯一入口是 `cache apply`。cache 文件由 Git 忽略（`init` 写入项目根 `.gitignore`）。

条目模型：`event_id`（内容哈希幂等键，含会话维度）、`type`（`add`/`update`/`delete`/`+1`/`-1`）、`target_refid`、`target_record_version`（失效判定基线）、`base_content`（暂存时的目标正文，供展示 diff）、`payload`（`{content, record_type, group}`，新增或修改的正文与记录类型）、`evidence`（`{reason, observation, event_id, kind, observed_at}`，内联证据原文）、`source`（任务或会话标识）、`created_at`、`processed_at`（处理时刻）、`status`。持久 `status` 只有 `pending`/`applied`/`discarded` 三态；`stale` 是读时派生态，不落盘。

- `cache add`：追加候选。`--op` 必须是 `add`/`update`/`delete`/`+1`/`-1`；`add` 需要正文与记录类型，其余需要目标记录。同一会话重复提交同一操作得到同一 `event_id`，返回 `{"duplicate": true}` 且不重复追加。返回 `{"event_id", "status", "duplicate"}`。
- `cache list`：列出待处理候选，按目标 refid 分组；返回 `{version, count, warning, groups}`，每组含 `key`、`kind`（`new`/`target`/`stale`）、`refid`、`stale`、`conflict`、`entries` 与目标记录的 `current` 快照。`conflict` 表示该组存在互相矛盾的候选。pending 超过 20 条时给出非阻断 warning（同时写入 stderr）。
- `cache show`：返回单条候选，附带 `current` 快照（目标记录当前正文与版本）与 `base_content`（暂存时的目标正文），供展示「原正文 vs 新正文」diff 与失效对照。
- `cache discard`：标记为 `discarded`；已落库条目拒绝丢弃。
- `cache apply`：落库或丢弃单条候选。`write` 复用既有写入栈（`memory.lock` + 备份 + baseline sha256 乐观并发 + 单行契约校验），并可用 `--content-file` 提供「改写后写入」的正文（优先于条目暂存的正文）。成功返回 `{event_id, status, record_id, ...}`。
- `cache prune`：清理已处理（`applied`/`discarded`）与已失效条目。`pending` 候选没有 TTL，不会自动过期，只在手动 prune 时按失效判定清理。返回 `{removed, kept, removed_ids}`。

失效判定是读时派生：目标记录的 `record_version` 与条目暂存时的 `target_record_version` 不一致（或目标已被删除）即视为失效。对失效条目执行 `cache apply --decision write` 会被拒绝，退出 1 并给出 `PSM_CONFLICT`，条目保持 `pending`。逐条独立成败：单条失败不影响其他条目。

`cache.lock` 与 `memory.lock`/`evidence.lock` 分层：`cache.lock` 是最外层，`cache apply` 持有它期间再取库内锁，库内写入沿用既有命令的顺序（先追加账本事件，再写记忆库），两者不嵌套。读命令（`list`/`show`）不取锁。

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

提供**新正文**的入口（`add`、显式 `update`、`merge`、`legacy migrate`、`cache apply` 落库、查看器 PATCH）在写入前经过确定性校验：去除首尾空白后必须单行，不得以标题、列表或代码围栏开头，不得包含 psm 结构标记。文本文件末尾的单个换行会被去除。历史多行正文的读取不受影响；与磁盘一致的 no-op 重提交、纯元数据变更（`status`、`score`、`tags`、`groups`）不触发校验。

- 校验失败时退出 1，错误带 `PSM_CONTRACT` 前缀并列出可定位原因；发生在任何持久化副作用之前——不追加账本事件、不产生备份、不留部分提交。
- `legacy migrate` 不整体失败：多行条目在结果中标 `ok: false` 并给出契约原因，合法条目继续迁移。
- 查看器 PATCH 的同一校验返回 400 `error: "CONTRACT"`，磁盘不变；重提交记录自身正文（即使多行）仍然合法，用于元数据维护。
- CLI 不做语义改写；宿主按 [expression-contract.md](expression-contract.md) 在调用前完成 STE 改写，改写失败时跳过候选而不是原样保存。

## MemorySession 结束结果

`MemorySession.endTask()` 返回 `cache` 状态。`staged` 表示候选已进入 cache，`total` 表示仍为 `pending` 的候选数，`next_action` 为 `cache apply`；`noop` 表示有暂存尝试但没有新的 pending 候选；`empty` 表示没有候选输入；`disabled` 表示自动保存和自动评分均已关闭。宿主必须向用户展示这些状态，不得把 `staged` 报告为已写入记忆库或 evidence ledger。



`MemorySession`（不是原始 CLI）在每个计量会话首次成功交付非空上下文时，对最终 `memoryContext` 全文估算一次 token（UTF-16 长度 ÷ 3 向上取整，算法标识 `utf16-length-div-3-ceil`）。估算严格大于 37,000（十进制）时，audit 通道发出 `action: "recall-usage"`、`outcome: "warning"` 事件，payload 附带 `recallUsage` 结构化结果（`checked`、`estimated_tokens`、`exceeded`、`threshold`、`algorithm`、`warning.message`）。提醒正文包含估算值、37,000 阈值、「压缩或复盘记忆」建议与「当前任务继续」含义；不含任何记忆正文。空召回、`auto_load` 关闭、加载失败不消耗检查机会；多任务宿主用共享 `recallState` 界定同一计量会话。原始 `read` 保持只读输出契约，不增加会话提醒。

## 标签显式写入

- `apply` 校验完整 taxonomy 计划，拒绝未知记录 ID 的 override，替换分类标准（不是与旧标准合并）。可用合法计划显式修复损坏的标签文件。
- `set` 要求记录存在，按逗号列表更新已有 override：本次添加会撤销旧移除，本次移除会撤销旧添加；同一标签同时出现在本次添加和移除时，最终派生仍由移除优先。损坏的 taxonomy 必须先经 `apply` 修复。
- 两者返回 `{applied: boolean}`，`false` 表示规范化后的目标字节与已有文件相同。计划或输入非法时退出 1，不落盘。
- 两者需具体操作的人工授权，检查库可写后共用 `memory.lock`；替换前备份已有 taxonomy 并校验，原子替换，拒绝覆盖符号链接。不序列化 `memory.md`，不追加 evidence，不改变 `record_version`；自动保存与评分不调用它们。

## 旧分组、迁移与旧查看器

新分类推荐标签；旧 `group` 保持解析、序列化与哈希兼容，不自动迁移。`groups apply` 计划须含非空 `group_dimension`、完整 `groups`、完整 `assignments`（每个现存记录为 group ID 或 null），且不可删除已有稳定 group ID。

`legacy scan` 返回 SHA-256 snapshot；迁移计划必须回传该 snapshot，且每项含唯一 temporary_id、source_hash、type、content。计划不合法时不修改库。`migrate-schema` 在 v1 输出“无可迁移前版”，未知/未来版本拒绝。

`viewer` 命令族已弃用。`viewer status` 保持只读兼容，输出既有 `{exists, official, up_to_date}` 字段并附 `deprecated` 与 `diagnostics`；官方识别只依据已知旧查看器产物哈希，无法识别时如实报告。`viewer install` 与 `viewer update` 退出 1，明确说明未执行旧查看器部署或更新，并指向统一 `preview` 与可选的 `runtime install`。旧产物 `view-memoery.js` 原字节保留、仍可自行运行，不会自动获得新功能。

统一预览与运行时部署契约见 [runtime.md](runtime.md)；旧查看器的 HTTP 契约与安全模型见 [viewer.md](viewer.md)。
