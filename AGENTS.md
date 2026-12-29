# AGENTS.md

## 项目概述

本项目是 AGENT 的 Skill 仓库，用于存放和管理各类自定义 Skill。

## 目录结构

- `skills/` - Skill 存放目录
- `AGENTS.md` - 项目配置文档
- `README.md` - 项目说明文档

## Skill 开发规范

### 文件结构
每个 Skill 必须包含 `SKILL.md`（大写）定义文件，可按需附带 `CHANGELOG.md` 及 `agents/`、`references/`、`scripts/` 等辅助目录。`SKILL.md` 是面向 AGENT 自动加载的文档；如需面向人类的安装/配置说明，可额外提供 `README.md`（参考 `skills/rd-mode/`）。

### 命名规范
- 使用小写字母和连字符
- 主名称与子名称使用连字符分隔（如：`领域-名称`）
- `name` 字段的字符集受官方 Agent Skills 规范限制：仅允许 `a-z`、`0-9`、`-`，不得以 `-` 开头或结尾，不得连续 `--`，且必须与所在目录名完全一致（不使用冒号等其它分隔符）

完整的格式约束（frontmatter 字段、目录结构、渐进披露、校验方式）见 [`docs/agent-skill规范.md`](docs/agent-skill规范.md)。

### argument-hint 规范

`argument-hint` 是 SKILL.md frontmatter 的**客户端提示扩展字段**，用于在支持斜杠命令的客户端里提示本 Skill 的调用参数。字段值写成**一行双引号字符串**，不写多行，不写说明文字。

**适用条件**（满足任一即必须配置）：

- Skill 提供固定选项或开关（如 `-g`、`--init`、`visual-review`）。
- Skill 文档定义了明确的输入槽位（如「待处理事项」「调查话题」）。

只有自然语言任务描述、没有固定输入槽位的 Skill 可以省略该字段。

**格式**：字段值由若干空格分隔的参数槽位组成，每个槽位只能是下列形态之一：

- `<name>`：必填取值槽位。
- `[name]`：可选取值槽位。
- `--flag`：必填选项。
- `[-a|--all]`：可选选项，`|` 分隔同一槽位的等价写法。
- `[--flag <value>]`：可选选项及其取值。

槽位内只写名字或取值骨架，不写参数说明；参数很多时只保留短骨架。

**兼容边界**：

- `argument-hint` 只是提示扩展。参数语义必须在 Skill 正文（或其 `README.md`、`references/`）中完整定义，不得依赖该字段执行。
- 参数说明的单一来源是根 README 的「参数速查」；Skill 正文不重复列参数。
- Bundled 脚本自身的 CLI 参数不写入本字段。

**同步来源**：参数语义变更时，先改根 README「参数速查」与 Skill 正文，再同步本字段。`scripts/validate-skill.mjs` 按显式清单强制检查清单内 Skill 的该字段。

## 文档规范（README）

根 README 只承担两件事：**安装索引** 与 **参数速查**，不写长篇流程说明。具体分工：

- **根 README**：安装方式 + 可用 skill 索引表 + 各 skill 的「参数速查」（调用示例、参数表、一句注意事项）。
- **skill 自身文档**：完整流程、注意事项、架构等细节，放在该 skill 的 `SKILL.md`（或 `README.md`）中。
- **参数说明只在根 README 维护一处**，skill 文档不重复列参数，避免双份维护。
- 根 README 每个 skill 都要有一个「详情」链接，指向其 `SKILL.md`（已提供 `README.md` 的 skill 指向 `README.md`）。

### 渐进式安装写法

安装说明一律「最简 → 逐步加参数」：先给一行最简命令，再逐步叠加 `--skill`、`--agent claude-code` 等参数并组合，而非平铺多个并列小节。

### 新增 / 修改 / 删除 skill 的同步清单

新增、修改、删除或重命名 skill 时，必须同步维护根 README 与 plugin marketplace，避免安装索引和 AGENT  插件入口不一致：

1. 「可用 Skill」索引表新增/修改/删除对应行（名称、一句说明、详情链接）。
2. 「参数速查」新增/修改/删除对应小节（调用示例 + 参数表 + 注意事项 + 详情链接）。
3. `.claude-plugin/marketplace.json` 的 `plugins` 数组同步新增/修改/删除对应条目，字段至少包含 `name`、`source`、`description`、`version`、`category`；`source` 使用与仓库 skill/plugin 目录匹配的相对路径（如 `./lite-team`）。
4. 确认 README 详情链接路径真实存在，无断链。
5. 修改后校验 `.claude-plugin/marketplace.json` 是合法 JSON。

## Agent skills

### Issue tracker

工单与规格使用 Local Markdown，保存在 `.scratch/<feature>/`。详见 `docs/agents/issue-tracker.md`。

### Triage labels

沿用五个默认 triage 角色名称，在本地工单中记录状态。详见 `docs/agents/triage-labels.md`。

### Domain docs

采用 single-context：根目录 `CONTEXT.md` 与 `docs/adr/`。详见 `docs/agents/domain.md`。
<psm>
召回分三途：
- 显式调用（`/psm <任务正文>`、`$psm <任务正文>` 或加载本 skill）：先召回，后行事。
- 用户明令查历史：径详查，不受召回门槛限制。
- 普通任务：缺上下文信息（项目约定、内部术语、历史决策）且项目历史可能实质改变答案或下一步时，也可执行召回

项目内部术语或缩写（含释义）、既有约定、可能复发之具体故障，皆为召回信号；任务繁杂、风险高、仅提项目名皆非。

召回必经 PSM（显式调用或 `psm-cli.js recall --incremental -- <任务正文>`）。后续 `recall --known <id@version,...> -- <任务正文>` 跨问题传完整清单：将上次末行 `NEXT_KNOWN` 增量按编号合并到上次 `--known`，同号替换、新号追加、空增量保留。3 位版本区分大小写，原样复制。只保留同项目仍完整可见的正文，Compact、分叉、换项目或不确定时清空重来。禁止直接读写 `.psm/` 内除 `.psm/wiki/` 外之路径。缺库或读取失败，明示未使用项目记忆，继续任务。

召回命中（输出含 `[编号][类型]` 记录头），即据所得作答，不再用 `grep`/`rg`/`find` 等文本搜索；确需核验，仅 read 已知路径之具体文件。

项目 Wiki 统一使用 `.psm/wiki/`。按 PSM 规则一页一事，索引列链接与摘要，结论注明日期与来源，变更保留取代历史。通过 `wiki save` 预览，明确授权后才写入。
事毕可请用户以 `/psm -g`、`/psm -r` 盘点、评分。
</psm>
