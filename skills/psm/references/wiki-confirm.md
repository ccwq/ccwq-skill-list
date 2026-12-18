# Wiki 收尾确认与分开写入（工单 09）

本文详述宿主如何在收尾时分开采纳 Wiki 页与短判断的完整契约。概述见 [SKILL.md 的「保存与评分」](../SKILL.md#保存与评分)；只读召回边界见 [wiki-recall.md](wiki-recall.md)。

## 运行时 seam

`MemorySession.endTask({ wikiPages, ... })` 在 `auto_save` 开启时，除 `savePreview` 外并列返回：

| 字段 | 含义 |
| --- | --- |
| `wikiPreview` | `{ items, skipped, error }`；`items` 每页 `{ key, kind:'wiki', path, content, evidence, indexUpdates, confirm_token }`。`path` 必须是项目内相对路径；`indexUpdates` 是勾选一并授权的必要索引更新 `{ path, snippet }`（涉及其他主题页的反向链接须另列确认，不顺带改写）。 |
| `wikiConfirmHandle` | 描述符 `{ item_count, next_action: 'applyWikiConfirmations' }`；token 与短判断 handle 独立。 |

`--no-save`（任务级或会话级）同时关闭两类内容建议：`wikiPreview` 与 `savePreview` 均为 `null`，零写入。`wikiPages` 缺省视为无 Wiki 候选，只出短判断预览。

宿主勾选后调 `applyWikiConfirmations(confirmed)`（确认信封原样回传 `wikiPreview.items` 条目）。逐页独立状态机：

| 状态 | 触发 | 后续 |
| --- | --- | --- |
| `written` | applyWikiPage 落盘且 verifyWikiPage 校验正文+索引通过 | 终态 |
| `partial-failure` | 正文已写、索引校验未通过 | 同轮重试只补授权索引（`retryIndexOnly`），不重写正文 |
| `paused-conflict` | 写前现场检测：页面已存在且正文 ≠ 预览 | 附按现状 rePreview（新 token 信封），重新勾选才可再应用；独立页继续 |
| `failed` | 写入或正文校验失败 | 本轮可原地重试（先查现场） |
| `already-done` / `declined` / `stale-confirmation` | 与短判断（07）同语义 | — |

## Wiki-first 链接门（spec §5.5）

两类都选且短判断正文带指向本轮新页的链接时：

1. 先 `applyWikiConfirmations`，页面写入且校验（正文+索引）通过；
2. 再 `applyConfirmations` 写带链接的短判断。
3. Wiki 未完成（partial/failed/paused 未恢复）时，短判断仅可按预览时独立列明的无链接备用文本写入：提案带 `linkless_content`，勾选信封加 `use_linkless_fallback: true` 且 `content` 与该备用文本全等——构成对该降级文本的明确确认。只选短判断时不链接未创建页；只选 Wiki 时不写短判断。

## 缺省 Wiki IO（`scripts/wiki-io.mjs`）

宿主未注入 `wikiIo` 时使用项目内缺省实现，安全契约：

- **首写创建（spec §3.1，工单 09 原生 Wiki）**：固定根目录与唯一索引 `index.md` 只在首次确认页写入时创建；预览、校验、未确认、只选短判断、`--setup` 接入均零创建（`resolveInsideWikiRoot` 只读、不 mkdir）。只管理 `.project-self-memory/wiki/`，不查找、不迁移、不采纳旧共享 Wiki。
- **物理包含性**：相对路径解析后取最近现存父链 realpath，核对仍在固定 Wiki 根 `.project-self-memory/wiki/` 内；绝对路径、`..` 越界、符号链接逃逸、目录/非普通文件目标一律拒绝（错误名 `WikiIoRefused`）。
- **真执行真回读**：授权索引更新逐条追加写入（临时文件 + rename 原子替换）并回读命中；正文回读逐字节比对。
- **现场报告**：`verifyWikiPage` 返回 `exists` 与 `current`（现场正文），供并发守卫与按现状重预览取基准。

注入的 `wikiIo` 只需实现 `applyWikiPage(page)` 与 `verifyWikiPage(page)` 两个异步方法；mock 注入仅用于编排测试，验收以缺省实现的真实文件契约为准。

## 纯函数入口

`skills/psm/scripts/wiki-confirm.mjs`：`planWikiPreview({ pages })`、`createWikiConfirmHandle(preview)`、`applyConfirmedWikiWrites(handle, io, { confirmed })`；`skills/psm/scripts/wiki-io.mjs`：`defaultWikiIo(projectRoot)`。会话编排见 `MemorySession`（`skills/psm/scripts/memory-session.mjs`）。
