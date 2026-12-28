# Changelog

All notable changes to this skill will be documented in this file.

## [5.5.2] - 2026-12-28

### Fixed / 修复
- npm 客户端将 CLI 总览、分级帮助和 `--` 正文哨兵交给同一份运行时处理，仅补充 `--view-memory` 与版本说明；新增 npm 包帮助回归覆盖，避免旧版帮助残留 MCP 入口。

### Changed / 更改
- 参考 `/ea` 的历史记录方法，将 Wiki 规则固化到 PSM 的保存、整理与接入流程，不调用或依赖其他 Skill。结论注明日期、来源及适用范围，代码记录关联仓库与提交，保留旧判断和取代关系。已接入项目重跑 `--setup` 时先展示旧规则差异，获批才替换。

## [5.5.1] - 2026-12-28

### Fixed / 修复
- CLI 空调用、`help`、`-h` 和 `--help` 显示用法，不访问记忆库；支持 `help recall`、`wiki save --help` 等分级帮助。
- `read` 拒绝未知选项和缺失、空白的过滤值，避免误输出全部有效记忆。`recall -- --help` 仍按查询正文处理。

## [5.5.0] - 2026-12-28

### Added / 新增
- 新增 `-c` / `--compile` 主题整理：独立维护模式，可附自由文本主题；不带主题即全库盘点。流程见 `references/compile.md`。
- 新增共享引用 `references/recall-acceptance.md`：召回验收的命中 / 未命中 / 退化 / 未验证判定、基线与复测口径、报告格式；`-c` 与 `-g` 共用同一口径。
- `-g` 增加保存前后流程：保存前从对话提炼典型问法与预期目标并取基线，保存后用同一问法复测召回；流程见 `references/curation.md`。
- `wiki save` 提案新增 `op: "update"`（按预览定点改写既有页正文，修旧引用）与 `indexRemovals`（按行精确删除授权的索引行，同义重复行去重、漏收录补索引）；两者同样受预览与版本保护，revision 绑定现场正文。

### Changed / 更改
- 短名 `-c` 从退役的 `--cache-write` 复用为 `--compile`；长写法 `--cache-write` 仍整次拒绝，`-a` / `--stage-candidate` 不变。
- 不提供物理删除：去重与清理一律走「改写正文 + 索引定点修补」。
- 召回验收口径细化：基线与复测固定同一条非增量 `recall --json -- "<问法>"`（`--json` 与 `--incremental` / `--known` 互斥）；短记忆取 `selectionAudit.selected_ids`，Wiki 目标须经 `--wiki-page` 复核可读，链接线索本身不算命中；零命中回退的索引兜底候选单列为经索引可达；基线零命中而复测命中记新增命中，仍算命中；正文精简与排序下降不判退化；每问法独立判定，并覆盖未改动的对照目标。

## [5.4.0] - 2026-12-27

### Changed / 更改
- 精简 Skill 常驻入口，按任务加载库管理、策展和行动计划。
- 增量文本协议不兼容旧清单：版本改为 3 位 Base64URL；`NEXT_KNOWN` 只回传新增或变化项。调用方按编号合并，空增量保留；升级时用 `--incremental` 重启。原命中集、顺序、存储及非增量输出不变。

## [5.3.1] - 2026-12-27

### Changed / 更改
- 增加 `NEXT_KNOWN` 跨问题清单并将增量版本标识缩短为最多 6 位
- 增量文本召回末尾增加 `NEXT_KNOWN`，合并并回传跨问题仍可见的完整清单，减少 Agent 手动维护遗漏
- `--json`、裸 recall 与 `--lean` 契约不变；SKILL.md、注入模板、CLI contract 和双入口测试补充跨问题清单、无命中保留和上下文失效规则

## [5.3.0] - 2026-12-26

### Added / 新增
- 新增 recall 增量召回：--incremental 交付带版本标记的正文，--known 清单内记录改短引用；裸 recall 与 --lean 输出不变
- SKILL.md 增加「增量召回」规则：首轮用 --incremental，后续轮用 --known；编号与版本原样复制，仅编号与版本同时匹配才出短引用，版本已变重发原文，省略清单即清空
- references/cli-contract.md 补充增量召回契约；根 README 与 skill README 补参数速查；根规则注入模板指向增量召回
