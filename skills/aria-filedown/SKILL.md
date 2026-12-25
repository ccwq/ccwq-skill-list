---
name: aria-filedown
description: 手动使用 aria2 执行稳定下载。仅当用户明确调用，或普通下载已出现网络错误且用户同意切换时使用；支持大文件、SDK、模型、压缩包、安装器和断点续传。
argument-hint: "<url> [output-dir]"
disable-model-invocation: true
metadata:
  version: "1.3.0"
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
2. 运行 `python <skill-dir>/scripts/aria2-wrapper.py --check`。此步骤只找 aria2c，不读取代理、不联网。退出码为 `0` 时复用回显的路径；已指定安装目录时，检查和下载都传入同一个绝对路径。
3. 检查未找到二进制时，按输出分支处置：
   - **给出候选安装目录**：告知用户该目录并单独征得安装同意，再执行 `--install`。未指定目录时使用用户级共享目录；同一用户换项目后也能复用。
   - **提示系统安装**：用系统包管理器安装后再检查，或请用户通过 `ARIA2C_BIN` 指定可信二进制的绝对路径。
4. 执行下方下载示例。`--` 前是包装器参数，`--` 后是 aria2c 参数和 URL。用 `--help` 核对安装版本；旧版本可能不支持直接以 `-d` 开头。只在已获允许时读取代理配置。回报代理来源，不回显代理值、签名 URL 或认证头。
5. 回报下载结果时，分开说明文件是否已落盘、字节数是否已核对、是否与发布方的校验值匹配。已知 HTTP 403 时报告服务端拒绝，不把它归入瞬时网络故障，不自动换 UA、镜像或代理重试。

目标文件下载默认使用固定的 Chromium 桌面 UA。显式传入 aria2c 的 `-U`、`--user-agent` 或 `User-Agent` HTTP 头时，保留用户指定值。不读取本机浏览器的 UA 或会话。

## 代理优先级

`--proxy` / `-p` > 进程环境 > 项目 `.env`；每一层内 `ARIA2_PROXY` > `PROXY`。

- 项目 `.env` 是 Git 仓库根目录的 `.env`；不在 Git 仓库时回退到当前工作目录。
- 只支持 `ARIA2_PROXY` 和 `PROXY`，不支持拼写错误的 `AIRA2_PROXY`。
- `.env` 仅作本次读取，不写入、不导出、不显示其中的值。

## 安装边界

包装器只在 Windows x64 自动安装固定版本 `1.37.0`。成功安装后保留本地完整性记录；校验失败时，重新安装仍须单独获准。普通检查不读取代理，也不检查在线更新。不自动扫描或迁移旧项目的 `bin`；复用旧副本时显式指定其绝对路径。

安装包下载发生网络错误时，由包装器按两轮、每轮最多两次尝试；轮内等待 10 秒，轮间等待 25 秒。这套安装重试不用于目标文件下载。

## 常用调用

```bash
# 仅检查本地 aria2c
python scripts/aria2-wrapper.py --check

# 缺少 aria2c 时，取得安装授权后使用共享目录安装
python scripts/aria2-wrapper.py --install

# 指定代理下载到系统 Downloads
python scripts/aria2-wrapper.py -p http://localhost:7897 -- https://example.com/file.zip

# 指定下载目录并查看 aria2 原生进度
python scripts/aria2-wrapper.py --progress tty -- --dir "download dir" "https://example.com/file.zip"

# 自动化读取下载生命周期
python scripts/aria2-wrapper.py --progress jsonl -- "https://example.com/file.zip"
```

JSONL 下载的 stdout 每行只有一个事件：`started`，随后是 `completed` 或 `error`。终止事件带退出码，不提供百分比。stderr 只提供包装器的诊断摘要；JSONL 不转发 aria2 原生日志。人工模式的原生日志可能显示 URL，不要将它原样贴入交接或对话。
