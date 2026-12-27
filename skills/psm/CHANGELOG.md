# Changelog

All notable changes to this skill will be documented in this file.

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
