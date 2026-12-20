---
name: aria-filedown
description: 手动使用 aria2 执行稳定下载。仅当用户明确调用，或普通下载已出现网络错误且用户同意切换时使用；支持大文件、SDK、模型、压缩包、安装器和断点续传。
disable-model-invocation: true
---

# aria-filedown

这是一个手动调用的下载辅助 Skill，不会自动接管下载任务。

## 何时建议使用

- 用户明确调用 `$aria-filedown`，或明确要求用 aria2 下载。
- 已发生 DNS、连接、TLS、传输、超时或 HTTP 5xx 等网络异常时，提示用户可切换至本 Skill；**收到当前下载目标的明确允许后**才执行。
- 用户明确反馈下载速度过慢时，可以提示此 Skill；不主动测速或预检 URL。

不要因为文件较大、来源在海外或“可能较慢”而自行调用。一次允许只覆盖当前目标的下载方式切换，不能复用于其他目标或后续下载。

## 执行边界

1. 确认目标 URL 和本次下载的授权。用户未指定目录时，使用系统 Downloads：Windows 读取 Downloads Known Folder，Linux 读取 `xdg-user-dir DOWNLOAD`，macOS 使用 `~/Downloads`。无法确定时请用户指定目录，不回退到当前工作目录。
2. 运行包装器的 `--check`。此步骤只找 aria2c，不读取代理、不联网。若未找到，先说明候选安装目录，单独取得安装授权后再执行 `--install`。
3. 执行下方下载示例。`--` 前是包装器参数，`--` 后是 aria2c 参数和 URL。用 `--help` 核对当前安装版本的示例；旧版本可能不支持直接以 `-d` 开头。
4. 只在已获允许时读取代理配置。回报代理来源，不回显代理值、签名 URL 或认证头。
5. 回报下载结果时，分开说明文件是否已落盘、字节数是否已核对、是否与发布方的校验值匹配。已知 HTTP 403 时报告服务端拒绝，不把它归入瞬时网络故障，不自动换 UA、镜像或代理重试。

目标文件下载默认使用固定的 Chromium 桌面 UA。显式传入 aria2c 的 `-U`、`--user-agent` 或 `User-Agent` HTTP 头时，保留用户指定值。不读取本机浏览器的 UA 或会话。

## 代理优先级

`--proxy` / `-p` > 进程环境 > 项目 `.env`；每一层内 `ARIA2_PROXY` > `PROXY`。

- 项目 `.env` 是 Git 仓库根目录的 `.env`；不在 Git 仓库时回退到当前工作目录。
- 只支持 `ARIA2_PROXY` 和 `PROXY`，不支持拼写错误的 `AIRA2_PROXY`。
- `.env` 仅作本次读取，不写入、不导出、不显示其中的值。

## 常用调用

```bash
# 仅检查 aria2c
python scripts/aria2-wrapper.py --check

# 指定代理下载；-p 与 --proxy 等价
python scripts/aria2-wrapper.py -p http://localhost:7897 -- https://example.com/file.zip

# 缺少 aria2c 时，先经用户确认再安装并下载
python scripts/aria2-wrapper.py --install --install-dir ./bin/aria -- https://example.com/file.zip

# 人工查看 aria2 原生进度
python scripts/aria2-wrapper.py --progress tty -- --dir "download dir" "https://example.com/file.zip"

# 自动化读取下载生命周期
python scripts/aria2-wrapper.py --progress jsonl -- "https://example.com/file.zip"
```

JSONL 下载的 stdout 每行只有一个事件：`started`，随后是 `completed` 或 `error`。终止事件带退出码，不提供百分比。stderr 只提供包装器的诊断摘要；JSONL 不转发 aria2 原生日志。人工模式的原生日志可能显示 URL，不要将它原样贴入交接或对话。

包装器保留 aria2 `1.37.0` 的固定版本。安装包的下载重试由包装器负责，两轮、每轮最多两次；轮内等待 10 秒，轮间等待 25 秒。这套安装重试不用于目标文件下载。
