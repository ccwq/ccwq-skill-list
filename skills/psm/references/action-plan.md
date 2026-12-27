# PSM 行动计划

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
