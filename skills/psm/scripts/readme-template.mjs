// readme-template.mjs — PSM 库内 README 纯渲染模板（工单 14 README 切片，未接线）。
//
// 规格 §3.5/§3.6 与工单 14 指针：`/psm --setup` 预览在所选库补缺 README，批准
// 才新建，已有 README 原样保留；README 是可选说明文档，不替代核心文件，不是
// 核心库的一部分。实际写入只发生在后续确认接入流程；本模块只做纯渲染。
//
// 模板内容按派发与规格固定为：
// - 简述 PSM、文件用途和预览命令；
// - 预览命令分槽位分支：旧库且已有可信旧查看器 → 从项目根运行
//   `node .project-self-memory/view-memoery.js`（历史拼写原样保留，不部署、
//   不升级、不把它当新版查看器）；新库或无旧脚本 →
//   `node <psm-skill-dir>/runtime-dist/psm-cli.js preview`，解释占位；
// - 说明单次/会话关闭、移除项目触发规则、卸载保留数据、备份后手动删除。

/**
 * 渲染库内 README 文本。
 * @param {object} ctx 渲染上下文
 * @param {'new'|'legacy'} ctx.slot 选址槽位（来自 data-root.selectDataRoot）
 * @param {boolean} ctx.hasLegacyViewer 项目内已有可信旧查看器文件（调用层判定）
 * @returns {string} 完整 README 文本（UTF-8，LF 换行）
 */
export function renderLibraryReadme({ slot, hasLegacyViewer }) {
  const useLegacyViewer = slot === 'legacy' && hasLegacyViewer === true;
  const previewCmd = useLegacyViewer
    ? 'node .project-self-memory/view-memoery.js'
    : 'node <psm-skill-dir>/runtime-dist/psm-cli.js preview';

  const previewNote = useLegacyViewer
    ? '项目内已有旧独立查看器 `view-memoery.js`，仍可自行运行；新版不部署、不升级它，也不把它当作新版查看器。'
    : '`<psm-skill-dir>` 是 psm 技能安装目录：把占位替换成实际技能目录路径，命令指向该目录下的 `runtime-dist/psm-cli.js`。';

  const coexistence = slot === 'legacy'
    ? '项目内同时存在旧库 `.project-self-memory/` 与新库 `.psm/` 时：psm 沿用旧库，\n不动未选中的目录；不合并、不搬动、不删除任何一侧数据。'
    : '本项目使用新库 `.psm/`。';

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
    '## 预览（只读浏览记忆）',
    '',
    '从项目根运行：',
    '',
    '```',
    previewCmd,
    '```',
    '',
    previewNote,
    '',
    '## 关闭自动行为',
    '',
    '- 单次关闭：任务调用时加 `--no-load` / `--no-save` / `--no-rate`。',
    '- 会话级关闭：`--no-load-session` / `--no-save-session` / `--no-rate-session`，持续至会话结束。',
    '',
    '## 移除项目触发规则',
    '',
    '项目根 `AGENTS.md` 中由接入写入的 psm 提示句，手动删除该行即可移除触发规则；',
    '记忆库数据不受影响。',
    '',
    '## 卸载与数据保留',
    '',
    '卸载 psm 技能不会删除本库：数据保留原处。要彻底清除数据，先备份，再由用户',
    '手动删除实际使用的库目录。',
    '',
    '## 并存说明',
    '',
    coexistence,
    '',
  ].join('\n');
}
