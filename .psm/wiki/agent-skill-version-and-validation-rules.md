# Agent Skill 版本与校验规范

适用环境：ccwq-skill-list 仓库（37 个 skill）；2026-12-25 实测验证。

## 版本号唯一来源

- 每个 skill 的版本号写在 `skills/<name>/SKILL.md` frontmatter 的 `metadata.version`（官方字段，string→string）。
- 顶层 `version:` 是遗留写法，新 skill 禁用；`validate-skill.mjs` 对顶层 version 告警。
- marketplace 副本：`.claude-plugin/marketplace.json` 的 `plugins[].version` 必须与 `metadata.version` 一致。
- 升级：`scripts/bump-version.py <skill> minor|patch|major --changelog "..."` 原位更新 `metadata.version`（保留 metadata 其他键）并同步 marketplace.json；缺 metadata 时自动补块。

## psm 的版本链路

- `skills/psm/scripts/version.mjs` 运行时读取 `skills/psm/SKILL.md` 的 `metadata.version`，不再硬编码。
- `release-info.mjs` 的 `runtimeVersion` 转引 `VERSION`；`build-runtime.mjs` 把它内联进 `runtime-dist/psm-cli.js` 与 manifest。
- `clients/psm/scripts/stage.mjs` 读 `SKILL.md` 的 `metadata.version` 核对/同步 `clients/psm/package.json`（`--sync-version`）。
- 改版本只改 `SKILL.md` 的 `metadata.version` 一处，然后 `node skills/psm/scripts/build-runtime.mjs` 重建运行时并 `node clients/psm/scripts/stage.mjs --sync-version`。

## 校验门禁（scripts/validate-skill.mjs）

- 缺 `metadata.version` → 错误。
- `metadata.version` 与 `marketplace.json` 的 version 不一致 → 错误。
- 顶层 `version` → 警告（遗留写法）。
- 校验命令：`node scripts/validate-skill.mjs --strict`；当前 37 个 skill，0 错误 0 警告。

## 常见错误

- 用 `bump-version.py` 时若 skill 只有 `metadata.version`（嵌套缩进），旧版脚本会误判为无 version 并试图追加顶层 `version:`；已于 2026-12-25 修复为解析 metadata 块并同步 marketplace。
- 只改 `marketplace.json` 不改 `SKILL.md`（或反之）会被校验拦下，不要绕过。
