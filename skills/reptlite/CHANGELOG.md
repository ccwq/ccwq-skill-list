# Changelog

All notable changes to this skill will be documented in this file.

## [2.0.0] - 2026-11-27

### Changed / 变更
- 无参数 `/reptlite` 改为显示功能描述、参数介绍、常用实例和当前调度状态；状态探测只读，不再自动创建调度。
- 新增 `-u/--up`，显式启动默认每 2 分钟的周期简报。
- 新增 `-d/--down` 作为推荐停止参数，保留 `-k/--kill` 兼容别名。
- 状态查询统一为 `-s/--status`，不再使用裸 `s`。
- 提示词版同步为 `:rp` 帮助状态、`:rpu` 启动、`:rpd` 停止，并保留 `:rpk` 兼容停止。

## [1.1.0] - 2026-11-21

### Added / 新增
- 简报增加总耗时、等待时间、预计剩余时间和子 Agent 模型信息。
- 为 implement、implement-spec 与 wayfinder 流程增加已完成和待执行摘要。
