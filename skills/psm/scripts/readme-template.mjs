// readme-template.mjs — PSM 库内 README 纯渲染模板。
//
// 规格 §3.5/§3.6：`/psm --setup` 预览在所选库补缺 README，批准才新建，已有
// README 原样保留；README 是可选说明文档，不替代核心文件，不是核心库的一部分。
// 实际写入只发生在后续确认接入流程；本模块只做纯渲染。
//
// 模板内容：
// - 简述 PSM 与文件用途；
// - psm 命令示例统一用 npm 客户端的 npx 写法（`npx @ccwq/psm ...`），不写
//   `<skill-path>` 占位或未脱敏的本机安装路径；旧独立查看器 view-memoery.js
//   不再在 README 中提及（旧脚本保留原样、仍可自行运行）；
// - 说明单次/会话关闭、移除项目触发规则、卸载保留数据、备份后手动删除。

/**
 * 渲染库内 README 文本。
 * @returns {string} 完整 README 文本（UTF-8，LF 换行）
 */
export function renderLibraryReadme() {
  return [
    '# PSM 记忆库说明',
    '',
    '本目录是 psm（Project Self Memory）的项目记忆库，由 psm 技能读写：保存项目经验',
    '短判断、证据与配置。本 README 是说明文档，不属于核心库文件，删除它不影响库功能。',
    '',
    '## 目录内容',
    '',
    '- `memory.md` — 正式经验记忆（短判断正文）。',
    '- `config.yaml` — 行为配置（只控制行为，不保存经验）。',
    '- `evidence.jsonl` — 证据账本（每条经验的依据记录）。',
    '- `wiki/` — 关联 Wiki（可选；首次确认保存 Wiki 页时才创建，帮助与任务开始不创建）。',
    '',
    '## 常用命令',
    '',
    '在项目根运行（需要 Node.js 22+）；npm 客户端与 Skill 使用同一份运行时，行为一致：',
    '',
    '```',
    'npx @ccwq/psm preview',
    'npx @ccwq/psm recall -- "问题正文"',
    'npx @ccwq/psm read',
    'npx @ccwq/psm library-status',
    'npx @ccwq/psm catalog --by tag',
    '```',
    '',
    '`preview` 只读浏览与维护记忆；`recall` 按任务正文召回相关记忆；`read` 读取记忆正文；',
    '`library-status` 查看库状态；`catalog --by tag` 按标签列出记忆。',
    '',
    '## 关闭自动行为',
    '',
    '- 单次关闭：任务调用时加 `--no-load` / `--no-save` / `--no-rate`。',
    '- 会话级关闭：`--no-load-session` / `--no-save-session` / `--no-rate-session`，持续至会话结束。',
    '',
    '## 移除项目触发规则',
    '',
    '项目根 `AGENTS.md` 中由接入写入的 `<psm>…</psm>` 标签块，手动整块删除即可移除触发规则；',
    '记忆库数据不受影响。',
    '',
    '## 卸载与数据保留',
    '',
    '卸载 psm 技能不会删除本库：数据保留原处。要彻底清除数据，先备份，再由用户',
    '手动删除实际使用的库目录。',
    '',
    '## 库目录',
    '',
    '本项目使用 `.psm/`（4.0.0 起唯一的数据目录名）。',
    '',
  ].join('\n');
}
