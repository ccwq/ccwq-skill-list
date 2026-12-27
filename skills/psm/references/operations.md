# PSM 库管理与运行时

## 库状态与门禁

普通路径（读、写、配置）一律先过库状态门禁。门禁只读既有文件：不建目录、不写文件、不补缺、不重置。

| 状态 | 判定 | 本次任务怎么做 |
|---|---|---|
| 缺库 | 目录不存在，或目录完全为空 | 说明「未使用项目记忆」并给出接入方法（显式 `init`）；独立工作继续，依赖历史结论的部分说明阻塞，不猜测 |
| 待迁移 | `.psm/` 不存在，但检测到已废弃的旧目录 `.project-self-memory/` | **读、写、召回全部停用**，退出码非零；只给出迁移指引（`migrate-slot --preview` → `--apply`）。不得当作缺库引导 `init`，否则会在旧数据旁建出空库 |
| 有效库 | 核心校验通过；零记录、无命中都算有效 | 正常读写。仅可选标签异常时停用标签检索，普通检索与读写照常 |
| 半初始化 | 必要文件不全、配置键不全，或目录含来源不明内容 | 只读诊断：报告缺了什么；维护操作停止 |
| 核心损坏 | 配置、正文或证据账本损坏 | 整库停读停写，指出失败点（配置 / 正文 / 证据账本）；不补缺、不重置 |

缺库与空目录每次任务只提示一次「未使用项目记忆 + 接入方法」。`init` 是显式接入手段，不是普通路径的回退：只有用户明确要求接入时才运行。写操作在落盘前复核库状态——库在检查之后被替换或损坏时拒绝写入，正文与账本保持原样。

`library-status` 与 `diagnose` 在待迁移状态下仍可运行：它们正是报告该状态并给出迁移指引的入口。

状态字段、输出格式与退出语义见 [cli-contract.md](cli-contract.md)。

## CLI 工作流

首选入口是运行时单文件：

```text
node <skill-path>/runtime-dist/psm-cli.js <command> [options]
```

`<skill-path>` 是本 Skill 自身目录，即 `SKILL.md` 所在目录，定位规则见[运行时定位](../SKILL.md#运行时定位)。它与当前工作目录无关。记忆库的位置由 `--project-root`、运行时绑定或当前工作目录决定，与 skill 目录无关：

- 显式 `--project-root` 优先；
- 运行时落在某项目的 `.psm/` 内时，默认操作该项目；
- 其余安装位置使用当前工作目录。

源码入口 `scripts/memory.mjs` 是同一份实现的薄兼容层，供宿主适配器与源码调试使用；它与运行时产物行为一致，不是另一套实现。

## 开发者参考

[Reference host adapter](reference-host.md) 保留为内部集成示例，不是本 Skill 的任务入口。

显式接入按 [setup](setup.md) 执行，只用统一 CLI 入口，不写临时脚本：

```text
node <skill-path>/scripts/setup.mjs plan --project-root <项目根>
node <skill-path>/scripts/setup.mjs apply --project-root <项目根> --plan-id <planId>
```

- `plan` 永远零写入；输出动作摘要与 `planId`。全部动作都是 `reuse` / `skip` 时直接报告「已接入，无需写入」并结束，不调用 `apply`。
- 存在写入动作时，把 `plan` 的差异展示给用户；用户明确批准后，用原样 `planId` 执行 `apply`（现场变化导致 planId 不一致会拒绝）。接入会补缺库内 `.psm/.gitignore`（忽略 `backups/`、`cache.jsonl` 与锁文件；已有文件原样保留），不创建 Wiki，也不安装其他技能。

## 统一 preview

Web 查看器已并入 CLI，不再需要单独部署脚本：

```text
node <skill-path>/runtime-dist/psm-cli.js preview
```

它只监听 127.0.0.1，输出带 `#token=` 的地址，并自动用系统默认浏览器打开。关闭自动打开等启动参数见[根 README](../../../README.md#psm)。写入走与 CLI 相同的锁、备份、原子替换和乐观并发。查看器不再提供暂存区（spec §6.1）；旧项目遗留候选经快照 cache 节只读可见，不提供落库、丢弃或清理操作。缺库或损坏库时保持只读诊断，不隐式初始化或修复。

只有用户明确要求「项目独立运行」时，才把运行时副本部署到项目：

```text
node <skill-path>/runtime-dist/psm-cli.js runtime install
node <skill-path>/runtime-dist/psm-cli.js runtime status
node <skill-path>/runtime-dist/psm-cli.js runtime update
```

部署只落一个文件到 `.psm/psm-cli.js`，不复制 skill 指令、参考文档、源码模块或测试。普通 `init`、`read`、`validate`、`preview` 不构成部署授权。已存在的旧独立查看器 `view-memoery.js` 保留原样、仍可自行运行，新版不再部署或升级它。运行时部署、升级保护与旧命令兼容见 [runtime.md](runtime.md)。

正文使用 `--content-file <path>` 或标准输入，避免 shell 转义。常用命令（`<skill-path>` 是本 Skill 自身目录）：

```bash
node <skill-path>/runtime-dist/psm-cli.js library-status
node <skill-path>/runtime-dist/psm-cli.js init
node <skill-path>/runtime-dist/psm-cli.js read --type pitfall
node <skill-path>/runtime-dist/psm-cli.js add --type fact --content-file conclusion.txt
node <skill-path>/runtime-dist/psm-cli.js score 0001 +1
node <skill-path>/runtime-dist/psm-cli.js inspect --trim-candidates
node <skill-path>/runtime-dist/psm-cli.js cache list
```
`cache list` / `cache show` 是旧候选（旧项目 cache.jsonl）的只读复核入口；`cache add` / `cache apply` / `cache discard` / `cache prune` 已随暂存流程退役（spec §6.3）。

### 旧库目录迁移（4.0.0）

4.0.0 起数据目录唯一为 `.psm/`，旧目录名 `.project-self-memory/` 不再被识别。检测到旧目录且 `.psm/` 不存在时进入「待迁移」状态，读、写、召回全部停用。迁移是一次性、两段式的显式操作：

```bash
node <skill-path>/runtime-dist/psm-cli.js migrate-slot            # 只读预览：源、目标、逐文件哈希、阻断项
node <skill-path>/runtime-dist/psm-cli.js migrate-slot --apply    # 用户看过计划并明确批准后才执行
```

- 预览零写入，列出源目录、目标目录、每个文件的字节数与 SHA-256，以及阻断项（源不存在、源不是普通目录、目标已存在）。
- 应用顺序：复制到暂存目录 → `rename` 为 `.psm/` → 逐文件 SHA-256 核对 → **全部一致后才删除旧目录**。任一步失败都清理本次创建的新目录，旧目录自始至终不被修改。
- 目标已存在时**拒绝执行**：不合并、不覆盖、不搬动任何一侧数据。
- 锁文件（`memory.lock` / `evidence.lock` / `cache.lock`）是进程瞬态状态，不迁移，在 `skipped` 里报告。
- 迁移后库内若存在 `setup-resume.json`（接入中断凭据），其目录身份已失效，需重新预览。

调用与参数统一见[根 README](../../../README.md#psm)，JSON 输出和退出语义见 [cli-contract.md](cli-contract.md)。格式约束见 [memory-format.md](memory-format.md)。
