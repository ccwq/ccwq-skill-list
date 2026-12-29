# PSM 记忆库说明

本目录是 psm（Project Self Memory）的项目记忆库，由 psm 技能读写：保存项目经验
短判断、证据与配置。本 README 是说明文档，不属于核心库文件，删除它不影响库功能。

## 目录内容

- `memory.md` — 正式经验记忆（短判断正文）。
- `config.yaml` — 行为配置（只控制行为，不保存经验）。
- `evidence.jsonl` — 证据账本（每条经验的依据记录）。
- `wiki/` — 关联 Wiki（可选；首次确认保存 Wiki 页时才创建，帮助与任务开始不创建）。

## 常用命令

在项目根运行（需要 Node.js 22+）；npm 客户端与 Skill 使用同一份运行时，行为一致：

```
npx @ccwq/psm preview
npx @ccwq/psm recall -- "问题正文"
npx @ccwq/psm read
npx @ccwq/psm library-status
npx @ccwq/psm catalog --by tag
```

`preview` 只读浏览与维护记忆；`recall` 按任务正文召回相关记忆；`read` 读取记忆正文；
`library-status` 查看库状态；`catalog --by tag` 按标签列出记忆。

## 关闭自动行为

- 单次关闭：任务调用时加 `--no-load` / `--no-save` / `--no-rate`。
- 会话级关闭：`--no-load-session` / `--no-save-session` / `--no-rate-session`，持续至会话结束。

## 移除项目触发规则

项目根 `AGENTS.md` 中由接入写入的 `<psm>…</psm>` 标签块，手动整块删除即可移除触发规则；
记忆库数据不受影响。

## 卸载与数据保留

卸载 psm 技能不会删除本库：数据保留原处。要彻底清除数据，由用户确认后手动删除实际使用的库目录。

## 库目录

本项目使用 `.psm/`（4.0.0 起唯一的数据目录名）。
