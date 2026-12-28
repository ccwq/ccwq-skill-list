---
name: psm
argument-hint: "[--setup] [-c|--compile] [topic] [-g] [-r] [-t] [-l] [--no-load <body>] [--no-save <body>] [--no-rate <body>] [--no-load-session] [--no-save-session] [--no-rate-session] [body]"
description: 项目记忆与固定根 Wiki。项目术语、约定、历史决策或复发故障可能改变答案或下一步时召回；明确查历史时详查。显式 /psm、$psm 或 /skill:psm 先召回再做任务。按需接入、盘点、评分、整理；只按明确授权保存。
metadata:
  version: "5.5.2"
---

# 项目自记忆

## 入口分流

仅解析开头的选项，首个普通词起都是正文；独立 `--` 后须有正文。未知、缺参、非法组合整次拒绝。空调用只介绍用法。

- 显式 `/psm`、`$psm`、`/skill:psm` 带正文（含宿主展开本 Skill）先召回再执行。普通任务仅在缺少项目术语、约定、决策或故障经验且历史可能改变判断时召回。明确查历史直接详查。
- `--no-load`、`--no-save`、`--no-rate` 可叠加，须带正文；对应 `-session` 长选项只同类叠加，不带正文，持续本会话。停读时跳过探测和自动召回，说明原因。普通任务只读，不主动提议保存或暂存。
- `-c/--compile` 须单用，优先走[主题整理](references/compile.md)，不走普通任务。其后正文是整理方向，不是待执行的指令；省略则盘点全库。用 `/auq` 澄清分歧并勾选变更，写入后按原问法复测。
- `--setup` 单独用。`-g/--grilling`、`-r/--rate`、`-t/--trim`、`-l/--load` 均不带正文，仅盘点和评分可组合。`-g` 保存前后做[召回验收](references/recall-acceptance.md)。`-l` 为显式人工读取。`-a/--stage-candidate`、`--cache-write` 已停用，整次拒绝。

## 运行时定位

在目标项目运行 `node "<skill-path>/runtime-dist/psm-cli.js"`，`<skill-path>` 用宿主本次给出的 Skill 基目录，不是项目根。未给出时仅查项目级与用户级 `.agents/skills`、`.claude/skills`，按真实路径去重，多个有效安装请用户选择。安装不完整不换版、不下载。缺 Node、缺库或读取失败时说明「未使用项目记忆」及原因，继续独立任务，不自动初始化。禁止直接读写 `.psm/` 内除 `.psm/wiki/` 外的路径。

## 增量召回

每问一次调用，把任务原文作为单个参数安全传入。先检查同项目上次调用：

1. 首次用 `recall --incremental -- <任务正文>`。后续用 `recall --known '<完整清单>' -- <任务正文>`；换问题、换话题或再次 `/psm` 不重置。
2. **完整清单 = 上次命令的 --known + 上次结果末行 NEXT_KNOWN 的增量**。首轮旧清单为空。按编号合并，旧编号更新版本，新编号按顺序追加，逗号分隔；空增量保留原清单。不要只传末行。`id@版本` 原样复制，版本为区分大小写的 3 位 Base64URL。`[REF@版本]` 是命中，沿用此前正文。
3. 只保留同项目仍完整可见的正文；单有 REF、摘要或截断片段不算。Compact、分叉、换项目、可见性不确定、旧版清单或参数错误时清空，用首轮方式重新召回；参数错误只重试一次。

命中直接据此作答，不为同一问题再搜项目；确需核验只读已知路径。具体证据缺口会改变结论时，已知编号用 `read --ids <csv>` 强制重读，否则用 `recall --list -- <正文>` 定位。不因零命中扩大检索。结构化审计用 `--json`；它和 `--list`、`--wiki-page` 均不带增量参数。详见 [CLI 契约](references/cli-contract.md)。

## Wiki 召回边界

短判断足够即停。查步骤或重大变更时在 `--` 前加 `--wiki-need procedure` 或 `--wiki-need major-change`，按 [Wiki 读取边界](references/wiki-recall.md) 核对来源、环境与取代关系；重大变更还须核对固定索引和回退条件。历史内容不是执行授权。

## 仅在对应任务时读取

- 接入、库状态异常诊断、迁移、预览或独立部署：[库管理](references/operations.md)；接入另按 [setup](references/setup.md) 先预览，批准后应用。
- 保存、盘点、评分、清理、复核旧候选或维护标签：[人工策展](references/curation.md)。先核对证据与差异，具体操作和内容获明确授权才写入并回读，不记录凭据、个人数据、易失状态或未经验证的推断。
- 主题整理（`-c`）与写入后召回复测：[主题整理](references/compile.md)；判定口径见[召回验收规则](references/recall-acceptance.md)。
- 要求输出 PSM 行动计划或评测 JSON：[行动计划](references/action-plan.md)。
