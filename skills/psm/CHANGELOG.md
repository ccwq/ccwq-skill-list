# Changelog

All notable changes to this skill will be documented in this file.

## [5.3.0] - 2026-12-26

### Added / 新增
- 新增 recall 增量召回：--incremental 交付带版本标记的正文，--known 清单内记录改短引用；裸 recall 与 --lean 输出不变
- SKILL.md 增加「增量召回」规则：首轮用 --incremental，后续轮用 --known；编号与版本原样复制，仅编号与版本同时匹配才出短引用，版本已变重发原文，省略清单即清空
- references/cli-contract.md 补充增量召回契约；根 README 与 skill README 补参数速查；根规则注入模板指向增量召回

