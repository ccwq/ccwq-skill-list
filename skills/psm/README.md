# PSM · 项目自记忆

`psm` 把经过筛选的项目结论保存到项目选中的库：新项目用 `.psm/`，已有 `.project-self-memory/` 优先沿用。

任务通过 `MemorySession` 加载相关记忆。它也负责保存结论和记录记忆的使用结果。

面向日常使用者的[离线 HTML 使用手册](manual.html)：自然语言请求、候选审核、概念边界与折叠维护说明；参数速查仍以根 README 为准。


## 安装

从插件市场安装（需先把本仓库加为 marketplace）：

```text
/plugin install psm --marketplace ccwq/ccwq-skill-list
```

或用 skills CLI 安装：

```bash
npx -y skills add https://github.com/ccwq/ccwq-skill-list --agent claude-code --skill psm
```

### Claude Code 收尾确认

插件自带本机 `psm-local` MCP，无需再注册同名服务。单装 Skill 时，可按下节做持久的项目级接入，也可用 `claude --mcp-config <配置文件>` 仅为一次新进程加载配置。`--mcp-config` 是 Claude Code 的终端启动参数，不是 `/psm` 的参数。用绝对路径替换以下占位符：

```json
{
  "mcpServers": {
    "psm-local": {
      "command": "node",
      "args": ["<skill-path>/scripts/claude-host.mjs", "<project-root>"]
    }
  }
}
```

交互确认需要支持 MCP 表单的 Claude Code（建议 v2.1.287 或更新）。表单里的勾选是收尾写入授权；点击取消、没有确认通道、或进程关闭，都不会凭对话记录续写。只装提示词且未接入该通道时，普通任务可读、可继续，但不自动保存。不配置代答表单的 `Elicitation` hook；该 hook 只用于隔离验收夹具。已明确授权的人工维护不走此收尾表单。

## 项目级 MCP 安装

从目标项目根调用 `/psm --install-mcp`（Claude Code）、`$psm --install-mcp`（Codex）或 `/skill:psm --install-mcp`（Pi），选择客户端，查看预览后确认。显式 `--setup` 成功验证记忆库后（含已有库）也可选装；普通任务不询问。安装不会建库或改全局配置。

不调用 Skill 时，可用同一个随包安装器。替换 `<skill-path>`、`<client>` 和 `<revision>`；第二条只在核对预览并同意后执行：

```text
node "<skill-path>/scripts/mcp-install.mjs" --client <client>
node "<skill-path>/scripts/mcp-install.mjs" --client <client> --apply <revision>
```

`<client>` 为 `claude-code`、`codex` 或 `pi`。默认用当前目录作为项目根，也可显式传 `--project-root <path>`。已有相同配置不重写；同名冲突先检查现有条目，安装器不覆盖。生成的配置绑定本机安装路径与项目根，**不要原样提交给团队**；移动项目或 PSM 后需要重新接入。

| 客户端 | 写到哪里 | 如何启动、验证和卸载 |
| --- | --- | --- |
| Claude Code | `.mcp.json` 的 `mcpServers.psm-local` | 从项目根启动 `claude`，按宿主提示审批，再用 `/mcp` 验证连接。可用 `claude mcp remove --scope project psm-local` 移除。 |
| Pi | `.pi/mcp.json` 的 `mcpServers.psm-local` | 从项目根启动 `pi`，信任项目并审批该服务；用 `/mcp` 验证，已有会话用 `/reload`。移除用 `pi mcp remove psm-local -l`。Pi 1.10.0 不支持 MCP 表单，能读取，不自动收尾写入。 |
| Codex | Windows `.codex/psm-mcp.ps1`；macOS/Linux `.codex/psm-mcp.sh` | 用 `& .\.codex\psm-mcp.ps1`（PowerShell）或 `sh .codex/psm-mcp.sh` 启动，再用 `/mcp` 验证。卸载只需移除对应启动脚本。Codex 0.117.0 普通启动不加载此配置；脚本只给本次进程传入 `--config`，不写 `~/.codex/config.toml`。 |

三端都由客户端启动本地 stdio 子进程，无需手动启动 Node 服务或开放端口。连接后，用一条只读任务验证 `begin`，需要历史步骤时再验证 `read_wiki`。Codex、Pi 的安装配置为只读；Claude Code 收尾只在宿主提供可信 MCP 表单时可写，取消或没有表单均不写。

**Codex 0.117.0 验收限制**：已确认启动脚本能加载配置，客户端能与适配器握手并请求工具清单；本机 `app-server` 的状态接口仍返回空工具表，未验收实际工具调用。如果 `/mcp` 同样不显示工具，请走 PSM 的 CLI 只读路径，不要改用户级配置来绕过。

### 手动配置

手动接入前，请先用宿主的 MCP 列表检查是否已有 `psm-local`。Codex 的启动参数只在进程内覆盖同名配置，不修改原文件；若已有同名用户条目，请先核对再选用项目启动入口。

- **Claude Code**：在项目根执行 `claude mcp add --scope project --transport stdio psm-local -- node "<skill-path>/scripts/claude-host.mjs" "<project-root>"`，或将上一节 JSON 的 `psm-local` 条目合并到项目根 `.mcp.json`。只试一次则用 `claude --mcp-config <配置文件>`。
- **Pi**：在项目根执行 `pi mcp add psm-local -l --exposure direct -- node "<skill-path>/scripts/claude-host.mjs" "<project-root>" --read-only`。先检查同名条目；Pi 的原生命令可替换现有条目。
- **Codex**：在项目根执行 `codex --config 'mcp_servers.psm-local={command="node",args=["<skill-path>/scripts/claude-host.mjs","<project-root>","--read-only"]}'`。这里的内联值是 TOML；Windows 路径示例用 `/`。不使用 `codex mcp add`，它会修改用户配置。

## 升级说明

2026-12-17 起，本 Skill 的名称、安装入口与调用名统一为 `psm`：技能目录是 `skills/psm/`，插件市场条目名是 `psm`，Codex 用 `$psm`、Claude Code 用 `/psm` 调用。

项目侧的既有记忆库不受影响：数据目录仍是 `.project-self-memory/`，库内文件、配置与历史记录保持原样，无需迁移或重建。升级只需重新安装一次本 Skill，旧目录 `skills/project-self-memory/` 不再是安装入口。


## 快速开始

从目标项目根目录调用 Skill 随附的运行时。`<skill-path>` 是本 Skill 自身目录（`SKILL.md` 所在处）：Codex 装在 `.agents/skills/psm/`，Claude Code 装在 `.claude/skills/psm/`。

```bash
node <skill-path>/runtime-dist/psm-cli.js library-status
node <skill-path>/runtime-dist/psm-cli.js init
node <skill-path>/runtime-dist/psm-cli.js config validate
node <skill-path>/runtime-dist/psm-cli.js validate
node <skill-path>/runtime-dist/psm-cli.js read
```

`library-status` 是只读的库状态查询：目录不存在或为空时报「未使用项目记忆」，库不完整或损坏时报出失败点。普通任务不自动建库——`init` 是显式接入手段。

常用人工操作：

```bash
node <skill-path>/runtime-dist/psm-cli.js add --type fact --content-file conclusion.txt
node <skill-path>/runtime-dist/psm-cli.js score 0001 +1
node <skill-path>/runtime-dist/psm-cli.js evidence inspect --record-id 0001
node <skill-path>/runtime-dist/psm-cli.js cache list
```

运行时是自包含单文件：Node 22+，无第三方依赖，不依赖相邻源码、参考文档或 `node_modules` 目录。源码入口 `scripts/memory.mjs` 是同一份实现的薄兼容层，供宿主适配器与源码调试使用。

skill 安装位置与项目记忆库位置互相独立：不需要在每个项目里再装一份 skill。运行时定位与降级规则见 [SKILL.md](SKILL.md#运行时定位)。

Skill 层的显式调用：Codex 用 `$psm`，Claude Code 用 `/psm`。

```text
$psm --setup # 显式接入项目记忆库
$psm -g      # 盘点经验
$psm -r      # 评价本次用过的记忆
$psm -t      # 清理过时结论
$psm -l      # 显式读取
```

[查看调用与参数](../../README.md#psm)。JSON 输出和退出语义见 [CLI contract](references/cli-contract.md)。

必须通过 CLI 或查看器读写活动文件。分类标准也由 CLI 显式应用；人工可编辑独立计划文件，不直接修改 `.project-self-memory/` 内的文件。

人工浏览或修改正文/类型/状态时，启动统一预览：

```bash
node <skill-path>/runtime-dist/psm-cli.js preview
```

它只监听 127.0.0.1 并输出带 `#token=` 的地址，并自动用系统默认浏览器打开。关闭自动打开等启动参数见[根 README](../../README.md#psm)。写入与 CLI 共用锁、备份与乐观并发。查看器不再提供暂存区（spec §6.1）；旧项目遗留候选经快照 cache 节只读可见，不提供落库、丢弃或清理操作。HTTP 契约与安全模型见 [viewer.md](references/viewer.md)。

只有需要项目独立运行时才部署一个运行时副本到项目：

```bash
node <skill-path>/runtime-dist/psm-cli.js runtime install
```

部署只落 `.project-self-memory/psm-cli.js` 一个文件，不复制 skill 指令、参考文档或源码模块。已有旧独立查看器 `view-memoery.js` 保留原样、仍可自行运行。运行时部署、升级保护与旧命令兼容见 [runtime.md](references/runtime.md)。

`self-memory/` 是只读 legacy 来源，只能通过 `legacy` 命令迁移，不能直接编辑。

## 它如何工作

```text
memory.md（记忆正文）
        +
evidence.jsonl（无正文的证据收据）
        +
cache.jsonl（跨会话待处理候选）
        ↓
MemorySession
        ↓
相关性 → 可信度/新鲜度 → 多样性 → token 预算
        ↓
最终 Agent payload
```

- `memory.md` 保存人可读的记忆正文和稳定记录 ID。
- `evidence.jsonl` 是只追加的审计账本。它保存评分和使用结果，不保存记忆正文或自由文本证据。
- `cache.jsonl` 是旧版暂存流程的遗留文件（已退役，该文件由 Git 忽略）。新版不再写入或清理它；旧项目遗留候选由用户点名后经 `cache list`/`cache show` 只读复核，确认走新版收尾流程。
- `MemorySession` 是自动记忆操作的唯一入口。该入口不向 Agent 暴露原始存储、CLI、shell 或文件系统能力。
- 可选 `tags.json` 提供项目自己的分类标准；读取时从正文派生多标签，不修改正文、记录版本或评分证据。

## 旧候选只读复核（cache）

暂存流程已退役：新版不提供暂存或批量落库，`cache add`/`cache apply`/`cache discard`/`cache prune` 与 `-a`/`-c` 及其长写法全部停用（见 [SKILL.md](SKILL.md#入口分流)）。收尾内容与使用反馈走收尾预览勾选直写（见 [SKILL.md](SKILL.md#保存与评分)）。

旧项目遗留的 `cache.jsonl` 保持原状：接入只报告未审数量和位置，不以清空为接入条件。用户点名时用 `cache list`/`cache show` 只读复核（含失效标记与「原正文 vs 现状」对照），按当前证据重新评估并走新版收尾确认；重复内容跳过，不能排除重复的评分不补记。复核或拒绝都不标记、不删除旧候选，不重建队列。详见 [SKILL.md](SKILL.md#旧候选只读复核)。

## 可选主题标签

新分类使用标签，已有 `group` 保持兼容，不自动迁移。每条记忆可有多个标签；分类标准缺失不影响记忆读写、自动加载或评分。

- 零配置识别正文行首 `[key=value]`，也支持 `[key=v1,v2]` 拆出多个标签；缺少或空白 `tags.json` 时仍生效。
- 项目 taxonomy 用 `any`/`all` 关键词规则匹配正文，采用大小写不敏感的字面量子串，不支持正则或词边界保证；应选精确项目词。人工通过 override 修正单条记忆，每条最多 8 个标签。
- `tags suggest` 只输出已有前缀与重复标识词的词频候选，不是 AI 分类，不联网，也不自动采纳。人工审核其 `taxonomy` 对象，补充项目规则后再显式应用；分类标准与 override 写入都需针对具体操作授权，自动保存和评分不会修改它们。
- 标签参与只读筛选与归因观测，**不参与检索 rank 排序**（本规格冻结语义）；无标签记录不因此被过滤，零相关记录不能仅靠标签入选，多样性仍按旧 `group` 分桶。
- 查看器支持多选标签任一匹配、按首标签分组，标签只读；标签文件损坏仅关闭全部标签并报告 warning，不让正常库进入只读模式。

格式、排序、降级与持久化边界见 [memory-format.md](references/memory-format.md)；调用示例与参数统一见[根 README](../../README.md#psm)，输出见 [CLI contract](references/cli-contract.md)。

## 四类 ID

| 字段 | 含义 | 示例 |
| --- | --- | --- |
| `record_id` | 一条记忆的稳定编号；内容更新后仍不变 | `0001` |
| `record_version` | `id`、类型、状态、分组和正文的 SHA-256 指纹；内容变更会得到新版本 | `a1b2…`（64 位） |
| `task_id` | 产生证据的任务编号；宿主可传入，未传入时按任务上下文稳定生成 | `task-8f…` |
| `event_id` | 一张证据收据的唯一键 | `auto-8f…`、`manual-UUID` |

自动事件 ID 由以下字段稳定生成：

`task_id + record_id + record_version + kind + source`

同一任务重试会得到相同 ID。审计账本返回 `duplicate`，不重复计分。

手工 CLI 操作默认生成新的 `manual-UUID`；需要重放同一次手工操作时，可显式传入相同 `--event-id`。

## 评分不是单纯计数

旧接口仍可读取 `positive`、`negative` 和 `last_scored_at`。这些字段由审计账本计算，不再是原始事实来源。

支持的事件包括人工正负反馈、直接应用成功/失败、仍然有效、迁移、投影修复和合并谱系。事件绑定记录版本：旧正文的成功历史不会自动转移到新正文。

自动正向证据必须同时满足：

1. 记录已由当前 `MemorySession` 加载；
2. `task_id` 等于当前任务；
3. `record_version` 等于当前加载版本；
4. 宿主确认记忆被直接采用且具有直接结果。

无法直接归因的失败不产生投票候选，既不自动扣分也不落库；这类结果留在会话里，进入 `-r` 讨论。Agent 自述的 evidence 或 conclusion 不能触发自动评分或自动保存。

## 上下文控制

自动加载不再等于 `read --all`。推荐的 `relevant` 模式按下面顺序选择：

1. 校验配置、记忆库和审计账本。
   任一项无法确认有效时，停止自动加载。
2. 排除 `review` 和 `disabled`；
3. 根据任务关键词、类型和旧分组计算基础相关性；标签仅作只读归因观测，不增加排序权重；
4. 应用可信度和新鲜度条件；
5. 排序并限制单一分组占用；
6. 在 `max_records` 与 `max_context_tokens` 内截断；
7. 生成不含正文的筛选审计记录（selection audit）。

`auto_load: false` 优先级最高：不会读取记忆正文，也不会将 sentinel 或其他记忆内容放入最终 payload。

`all` 只用于显式维护或诊断。普通任务使用 `relevant`。

配置缺失、非法或损坏时，不得静默回退到 `all`。

## 接入宿主

每个 Agent 任务创建一个 `MemorySession`，以 `beginTask()` 开始、以 `endTask()` 结束。宿主负责：

- 传入任务上下文和显式保存候选；保存前按[内置表达契约](references/expression-contract.md)把候选正文改写为紧凑单行；
- 捕获最终 payload、capabilities、selection audit 和任务结果；首次非空召回超过 37,000 估算 token 时把 `recallUsage` 提醒展示给用户；
- 多任务宿主显式共享 `recallState` 对象以界定同一计量会话（详见 [Reference host adapter](references/reference-host.md)）；
- 仅在存在直接、可归因的宿主结果时提交自动 evidence；
- 不向 Agent 暴露 shell、filesystem 或 raw memory CLI。

可运行示例见 [Reference host adapter](references/reference-host.md)。它是参考接入，不代表任何生产宿主已经采用该 Skill。

## 安装与验证

测试覆盖以下范围：

- 源目录入口与安装副本的 Junction 入口。
- 审计账本的幂等性和记录版本绑定。
- 自动行为开关与 token 预算。
- 安装隔离与运行时基准测试。

必须在一次性副本中验证安装。不得把以下运行产物写回源 Skill 目录：

- `.project-self-memory` 与 `.agents`。
- lockfile 与 PID 文件。
- port 与 stream 文件。

具体流程见 [Disposable-copy 安装卫生](references/install-hygiene.md)。

## 设计边界

- 不自动删除、合并、改写正文或改变记录状态。
- 新写入的正文必须符合单行契约（宿主按[内置表达契约](references/expression-contract.md)改写，CLI 确定性校验）；历史多行记录保持可读，不迁移、不批量改写。
- 每个计量会话首次成功交付非空记忆时估算 token；严格大于 37,000 时发出非阻断提醒，任务继续，提醒不是整理授权。
- 不把高分当作当前真相；历史记忆仍需要现场验证。
- 不在第一版引入向量库、远程 embedding 或云端同步。
- 不试图 sandbox 整个 Agent；真实宿主仍需管理它授予的能力。

