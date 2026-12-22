---
name: cc-hud-cfg
argument-hint: "[--export <zip路径>] [--import <zip路径>] [--inspect <zip路径>] [--dry-run]"
description: 导出与导入 claude-hud 状态栏配置：把主配置、覆盖层与 statusLine 段打包成 zip，或从 zip 恢复配置并备份原文件。用户要求备份/迁移/导出/导入 hud 状态栏配置、换机器后恢复状态栏样式、或需要打包 claude-hud 配置时使用。
metadata:
  version: "1.0.0"
---

# cc-hud-cfg — claude-hud 配置导出导入

把 claude-hud 的配置打包成 zip，或从 zip 恢复。只动 hud 相关文件，不碰 Claude Code 的其它设置。

## 何时进入

用户要求导出、备份、迁移、导入 claude-hud 配置时进入。其它情况不启用。

## 工具

脚本在本 Skill 目录下的 `scripts/hud_cfg.mjs`，用 Node 运行（需 Node 18+）：

```bash
node <skill基目录>/scripts/hud_cfg.mjs export --out <zip路径>
node <skill基目录>/scripts/hud_cfg.mjs import --zip <zip路径>
node <skill基目录>/scripts/hud_cfg.mjs inspect --zip <zip路径>
```

## 导出的内容

| 包内条目 | 来源 | 导入去向 |
|---|---|---|
| `hud/config.json` | `<配置根>/plugins/claude-hud/config.json` | 同路径，覆盖 |
| `hud/claude-hud.json` | `<配置根>/claude-hud.json` | 同路径，覆盖。不存在则包内无此条目，导入时不覆盖 |
| `hud/statusline.json` | `<配置根>/settings.json` 的 `statusLine` 键 | 写回 `settings.json` 的 `statusLine` 键，其余键原样保留 |
| `hud/manifest.json` | 本工具生成 | 不导入，供 `inspect` 读 |

「配置根」默认取 `$CLAUDE_CONFIG_DIR`，未设时用 `~/.claude`。`--config-dir <目录>` 可显式指定。

### 导出时剔除的键

`display.externalUsagePath` 与 `display.externalUsageWritePath` 记的是本机绝对路径，换机器必然失效，导出时从包内剔除，并在 manifest 里记下剔除事实。导入方要自己指定这两个键。

## 流程

### 导出

1. 运行 `export --out <zip路径>`。脚本会打印打包了哪些文件、剔除了哪些键。
2. 把 zip 路径告诉用户。zip 内条目名一律用正斜杠，Linux 与 macOS 的 `unzip` 能正常解开。
3. 若提示「未发现覆盖层」，说明本机没有 `claude-hud.json`，包内不含该项——这不是错误。

### 导入

1. 先跑 `inspect --zip <zip路径>` 看包内容与 manifest 版本。manifest 版本与当前工具不一致时，提醒用户导入结果需人工核对。
2. 再跑 `import --zip <zip路径> --dry-run`，把将写入的文件与覆盖动作列给用户确认。
3. 用户确认后去掉 `--dry-run` 执行正式导入。
4. 导入会先备份被覆盖的文件到 `<配置根>/plugins/claude-hud/backup-<时间戳>/`，并打印备份路径。告知用户备份位置。

导入后 hud 每帧重读配置，下一次渲染即生效，**不需要重启 Claude Code**。

## 边界

- **不改 `settings.json` 的其它键**。只替换 `statusLine` 这一个键；包内没有 `statusline.json` 就不动 `settings.json`。
- **不装 hud**。目标机器还没装 hud 时，用 `hud install` 写 `statusLine`，本 Skill 只管配置。
- **包路径不外扩**。只认上表四个固定条目名，包内多塞的路径不会被写入磁盘。
- **导入不合并**。`config.json` 是整体覆盖，不是按键合并；要保留目标机部分设置，先手工合并再导入。
- **备份目录不自动清理**。每次导入留一份，用毕由用户自行删除。

## 常见情形

**换机器恢复状态栏样式**：在旧机器 `export --out hud.zip`，把 zip 拷到新机器，在新机器 `inspect` → `import --dry-run` → `import`。若新机器还没装 hud，先 `hud install`。

**只想看包里有什么**：`inspect --zip <zip路径>`。

**导出的包要给别的机器用**：确认包内不含本机绝对路径。`externalUsagePath` 系列已自动剔除；`manifest.json` 里的 `sourceConfigDir` 只是来源记录，导入时不参与路径解析。
