# Ignore 规则

`-i` 不是提交模式。它按 `package.json`、`pyproject.toml` 或 `requirements.txt` 识别 Node.js/Python，并增量维护 `.gitignore`；用户可显式传 `node python` 限缩技术栈。

- 每个新增组使用 `# Git-up：...` 中文说明。
- 默认不添加 `.env`/`.env.*`；用户必须以 `--add <规则> --reason <原因>` 显式请求。
- 已有等价规则跳过，保留手写内容。
- `--dry-run` 只展示结果。
- `--clean` 只预览 Git-up 管理区块的重复规则；仅 `--clean --apply` 删除，且不删除手写规则。

```powershell
node "$env:USERPROFILE\.claude\skills\git-up\scripts\gitignore_manager.mjs" --cwd .
node "$env:USERPROFILE\.claude\skills\git-up\scripts\gitignore_manager.mjs" --cwd . node python
node "$env:USERPROFILE\.claude\skills\git-up\scripts\gitignore_manager.mjs" --cwd . --add "tmp/" --reason "本地调试输出"
node "$env:USERPROFILE\.claude\skills\git-up\scripts\gitignore_manager.mjs" --cwd . --clean
```

Linux 与 macOS 用系统 shell：

```bash
node ~/.claude/skills/git-up/scripts/gitignore_manager.mjs --cwd .
node ~/.claude/skills/git-up/scripts/gitignore_manager.mjs --cwd . node python
node ~/.claude/skills/git-up/scripts/gitignore_manager.mjs --cwd . --add "tmp/" --reason "本地调试输出"
node ~/.claude/skills/git-up/scripts/gitignore_manager.mjs --cwd . --clean
```

脚本是 Node.js ESM 文件，扩展名为 `.mjs`。用 `python` 调用会报 `No such file or directory`。

---

# `-iv` / `--ignore-verify` 忽略校验

`-iv` 找出**被仓库内各级 `.gitignore` 命中、但仍处于 Git tracked 状态**的路径。经用户确认后，只从 Git 索引中取消跟踪，不删除或改写工作区文件。

`-iv` 是独立主模式，不解释为 `-i -v`。它继承 `-i` 的互斥边界：不与 `-p/-c/-d/-g/-s/-z/--modify` 混用。本模式**不授权 commit，不授权 push**。

## 规则来源

1. 包含仓库根目录及子目录中的 `.gitignore`。
2. **排除** `.git/info/exclude`。
3. **排除**全局 `core.excludesFile`。
4. 候选集合以 Git 实际 ignore 判定为准，负规则 `!` 生效。

实现用空 `--exclude-from` 覆盖额外排除源，再配 `--exclude-per-directory=.gitignore`，从而在机制上排除 `.git/info/exclude` 与全局 excludes。命中规则来源用 `git check-ignore -v --no-index` 取得，只用于**展示**，不用于决定候选集合。

## 候选分类

| 分类 | 判定 | 确认粒度 | 执行 |
|---|---|---|---|
| 普通 | 无工作区修改、无暂存变更 | 一次批量确认 | 批量取消跟踪，不用 `-f` |
| 风险 | 有工作区修改或暂存变更 | **逐文件**确认 | 单文件取消跟踪，必要时才加 `-f` |
| submodule | 索引 mode `160000` | 不确认 | 只提示「已跳过（submodule）」，不取消跟踪 |

`-f` 只用于已逐文件确认、且扫描结果标记 `needs_force`（暂存内容与 HEAD、工作区三者都不同）的单个风险文件。判定不依赖 Git 报错文案。不得把单文件强制授权扩张到其他文件。

## 交互契约

一次调用内完成：

1. `scan` 扫描候选。
2. 展示预览。
3. 普通候选批量 `AskUserQuestion` 确认。
4. 风险候选逐文件 `AskUserQuestion` 确认。
5. `apply` 执行已确认单元。
6. 展示分类结果汇总。

**未经确认，绝不修改索引。无需第二次调用 `--apply`。**

预览至少展示每个候选的：路径、命中的 `.gitignore` 文件、规则行号、规则文本、工作区状态、暂存区状态、分类。

## 脚本接口

`scripts/ignore_verify.mjs` 是 Node.js ESM 文件（`.mjs`）。

### scan（只读）

```bash
node scripts/ignore_verify.mjs scan --cwd .
```

输出 JSON：

```json
{
  "repo": "...",
  "candidates": [
    {
      "path": "a.log",
      "rule_source": ".gitignore",
      "rule_line": "1",
      "rule_pattern": "*.log",
      "index_status": " ",
      "worktree_status": " ",
      "category": "normal",
      "needs_force": false
    }
  ],
  "summary": { "total": 1, "normal": 1, "risk": 0, "submodule": 0 }
}
```

### apply（按确认结果执行）

确认清单写成 JSON 文件后传入：

```json
{ "normal": ["a.log"], "risk": ["b.log"] }
```

```bash
node scripts/ignore_verify.mjs apply --cwd . --decisions decisions.json
```

- `normal` 只接受扫描分类为 `normal` 的路径；`risk` 只接受分类为 `risk` 的路径。粒度不符记入 `rejected`，不执行。
- 未出现在确认清单中的候选记入 `skipped`（用户跳过），不做任何 Git 操作。
- 不在扫描候选中的路径记入 `rejected`。

输出 JSON 分类汇总：

| 字段 | 含义 |
|---|---|
| `untracked` | 已取消跟踪的路径 |
| `forced` | 使用 `-f` 强制取消跟踪的路径 |
| `failed` | 执行失败项及原因 |
| `skipped` | 用户未确认而跳过的候选 |
| `submodule_skipped` | 因 submodule 而跳过的路径 |
| `rejected` | 粒度不符或不在候选中的路径 |

## 执行与失败语义

1. 只修改 Git 索引，不删除、覆盖或改写工作区文件。
2. 不自动创建 commit，不自动 push。
3. 普通候选作为一个确认与执行单元；每个风险候选作为独立确认与执行单元。
4. 一个执行单元失败时，保留此前成功单元的结果。
5. 不做全局回滚，避免恢复到 HEAD 时破坏用户原有 staged 状态。
6. 最终明确报告每个失败项及原因。

## 路径安全

含 `[`、`]`、`*` 等 pathspec 特殊字符的路径必须按字面匹配。脚本统一用 `:(literal)` 前缀；批量场景下每条 pathspec 都带该前缀，且 pathspec 文件内容本身用 NUL 分隔（`--pathspec-file-nul` 只改分隔符，不关闭通配解释）。
