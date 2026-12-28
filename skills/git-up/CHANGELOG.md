# Changelog

All notable changes to this skill will be documented in this file.

## Unreleased

### 3.3.0 组合模式
- 新增组合模式 `-pcb`、`-pcbP`、`-cb`、`-cbP`、`-bP`，把提交、本地合回主分支与推送接成一条链，阶段顺序固定为提交 → 合回 → 推送。`-cb`、`-cbP` 的计划来源与深度继承等同普通 `-c`；`-bP` 不读计划、不提交未提交内容。
- 新增 `references/composition.md`：组合形态表、提交前只读定源、残留检查、合回、推送的阶段链与停止条件，以及 `-bP` 的原样携带与内容级校验契约。
- 新增 `scripts/carry.mjs`（Node.js ESM）：`inspect` 只读给出改动清单与指纹，`backup` 建立本地恢复点并写出携带清单，`restore` 按清单还原暂存与未暂存双层、未跟踪文件、内容与文件模式并逐路径校验，`--out` 可把恢复结果落盘并绑定 `merged_head` 与 `previous_target`。
- 新增 `scripts/push_main.mjs`（Node.js ESM）：`inspect` 在提交或合并前只读绑定本地主分支的既有 upstream 与唯一推送地址并落盘不含地址的凭据，`push` 拿该凭据与合并结果一起推送，显式单一 ref，只对网络与传输类失败按每轮 2 次共 2 轮重试。

### 合回提示
- 执行前的只读分支核对保留，但非主分支时不再提前建议 `-b`，只告知当前分支与主分支。
- 提交成功后，若仍在同一已知非主分支、且 `git rev-list` 与 `git merge-base` 证明该分支确有未合入主分支的提交，汇报末尾给一次「可用 git-up -b 将当前功能分支合回 <主分支>」。只建议，不自动执行。
- 只规划、无提交或全部失败、主分支不明、无待合入提交，以及已带 `-b` 的组合（`-pcb`、`-pcbP`、`-cb`、`-cbP`、`-bP`）都不提示。推送失败时先报实际失败再提示。委派由最终汇报方提示一次。

### 组合模式约束
- `-pb`、`-pP`、裸 `-P` 非法；未带 `-b` 的组合与独立 `-b` 语义不变。
- 限定计划仍只允许裸 `-c` 复用；`-r` 与明确自然语言范围同合回、推送的既有冲突不放宽。
- 推送目标在提交前由只读预检绑定成凭据，推送时逐项比对；主分支没有 upstream 时直接停止本轮，不降级提交，提示可另行用 `-pcb`。
- `-pcb`、`-pcbP` 提交失败或无有效提交时不切换、不合回、不推送；提交后复核仍在预检的来源分支、目标 OID 未漂移；存在非 Git-ignore 残留改动时停在合回之前，提示可单独用 `-bP`，不隐式提交或 stash。
- `-bP` 工作区脏时必须经 `AskUserQuestion` 二选一：原样携带再推送、停止保持原状。选携带前说明本地暂存备份会写入 Git 对象；未授权时无任何写操作。携带决策前只运行不写 Git 对象的命令。
- 携带需保留原 staged/unstaged 双层、未跟踪文件、内容与模式，不新增提交，忽略文件不进备份也不被覆盖。校验是内容级比对，路径或状态相同不算通过。携带路线还原成功后工作区预期仍是脏的。
- 合并已完成但恢复或校验受阻时保留恢复点 OID 与当前现场，不推送、不回滚、不删备份。
- 组合模式的推送只推合回后的本地主分支，不创建 upstream、不改 remote 或 push 配置、不 force、不为重试 non-fast-forward 而 fetch。
- `-bP` 的只读预检顺序固定：先 `carry inspect` 判定工作区状态，再 `push_main inspect` 绑定推送目标；工作区脏时绑定凭据加 `--require-restore`，恢复失败后工作区即使暂时看起来干净，缺有效恢复结果的推送仍被拒绝。

### 新增
- 新增 `-r` / `--session-relative` 与明确的自然语言范围，仅纳入归属明确、可独立交付的整文件，保留并报告混合或归属不明项。不自动切 deep 或 push。
- 同会话可先审阅限定计划，再用裸 `-c` 校验并执行原计划。允许同分支无关提交领先；历史触及计划路径、计划变化或缺少原凭据时停止，不暂存、不提交。
- 新增 `-b` / `--back`，交互处置未提交改动后回到本地主分支并合并；优先快进，预判冲突时停在原分支。不联网、不删除来源分支。
- `-p`、`-c` 和组合模式共用主分支识别，在非主分支上提醒一次但不打断操作。
- 新增独立主模式 `-iv` / `--ignore-verify`：找出被仓库内各级 `.gitignore` 命中、但仍处于 Git tracked 状态的路径，经用户确认后只从 Git 索引取消跟踪，不删除或改写工作区文件。`-iv` 是独立主模式，不解释为 `-i -v`，继承 `-i` 的互斥边界，不与 `-p/-c/-d/-g/-s/-z/--modify` 混用，不授权 commit 或 push。
- 新增 `scripts/ignore_verify.mjs`（Node.js ESM，`.mjs`）：`scan` 子命令只读扫描并输出候选清单（路径、命中的 `.gitignore` 文件、规则行号、规则文本、工作区状态、暂存区状态、分类）；`apply` 子命令重新扫描并按 Agent 层已经确认的决策清单执行取消跟踪。完整 `-iv` 模式由 Skill 层在一次调用内编排扫描、预览、确认与执行，不需要用户第二次调用 `--apply`。
- 候选来源只取仓库内各级 `.gitignore`：用空 `--exclude-from` 覆盖额外排除源并配 `--exclude-per-directory=.gitignore`，在机制上排除 `.git/info/exclude` 与全局 `core.excludesFile`；负规则 `!` 按 Git 实际判定生效。

### 约束
- 确认粒度按分类固定：普通候选一次批量确认，风险候选（有工作区修改或暂存变更）逐文件确认。`apply` 校验决策清单的粒度，粒度不符记入 `rejected` 不执行。
- `-f` 只用于已逐文件确认、且扫描标记 `needs_force`（暂存内容与 HEAD、工作区三者都不同）的单个风险文件；判定不依赖 Git 报错文案，不得把单文件强制授权扩张到其他文件。
- submodule（索引 mode `160000`）只提示「已跳过（submodule）」，不允许本模式取消跟踪。
- 只修改 Git 索引；不删除、覆盖或改写工作区文件；不自动创建 commit，不自动 push。
- 普通候选作为一个确认与执行单元，每个风险候选作为独立单元；一个单元失败时保留此前成功单元的结果，不做全局回滚，避免恢复到 HEAD 时破坏用户原有 staged 状态。
- 含 `[`、`]`、`*` 等 pathspec 特殊字符的路径统一用 `:(literal)` 前缀按字面匹配；批量场景每条 pathspec 都带该前缀，pathspec 文件内容本身用 NUL 分隔。

### 3.0.0 模式迁移
- 默认规划改为文件级：`-p` 等价旧 `-zp`，不生成同文件语义补丁；旧 `-z` 参数保留兼容。无参数仍仅生成单条提交信息。
- **不兼容变更**：`-d` / `--deep` 启用深度规划，单独使用等价 `-dp`，不授权提交。原讨论功能迁移为 `-g` / `--grilling`；`--discuss` 保留为旧长参数兼容别名，反馈直接调整仍使用 `--modify`。
- Grilling 逐问审查计划的分组、范围、依赖与风险，每轮 1–3 问，使用可用的 `AskUserQuestion` 给推荐选项并等待用户回答；继承当前深度，无计划先规划，不自动切 deep、不隐含提交。`-d -g` 审查深度计划，`-z -g` 仅审查文件级范围与顺序；与其他主动作互斥，本技能自足，不依赖外部 grilling skill。
- `-c` 继承会话最近计划的深度；默认文件级计划调用现有检查器/执行器时传 `--ez-fast`，深度计划不传。`-dc` 将默认计划重新深度规划，`-zc` 遇深度计划拒绝，不降级。
- `-ds/-dsP` 委派深度规划与执行。`-d` 与 `-z` 冲突；暂存区、范围、依赖与最终目标树校验保持不变。
- 此变更调整默认提交粒度，不宣称等语义质量下的性能提升；批量材料准备实验工具不纳入发布。

### 性能
- 执行器的 Git 调用次数减少约四分之一。目标快照此前额外记录 `tracked_files` / `untracked_files` / `target_diff` / `target_diff_stat` 四项，但最终校验只比对目标树、范围工作区状态与 index，这四项从未被读取。其中 `git diff HEAD` 是全量 diff，单次开销最高，现已删除。
- 每步不再重复探测暂存区。此前先 `git diff --cached --quiet` 判差异，再取一次 `git diff --cached --name-only` 拿路径，同一状态探测两遍。现由一次路径列表同时回答「有无差异」与「差异涉及哪些路径」。读取失败仍按失败处理，不会被当成无差异静默跳过。
- 末尾的 `git rev-parse HEAD` 复用已取得的提交 SHA，不再重复执行。范围路径校验在工作区已全部存在时跳过 `git ls-tree` 回查基线提交。
- 新增 `scripts/plan_context.mjs`：一次调用返回规划所需的全部输入（改动文件清单、diff 统计、当前分支、最近提交标题），内部的 Git 调用并发执行。Agent 规划时不必再分开跑多次 `git` 命令探提交信息惯例。

### 修复
- 范围校验改用 NUL 分隔的基线路径，避免已删除的中文路径因 Git 转义被误判为 `invalid_plan`，同时保留路径中的空白字符。
- 全局安装时的脚本调用路径。`references/ignore.md` 的示例此前写 `skills/git-up/scripts/gitignore_manager.mjs`，这是仓库内相对路径。skill 装在 `~/.claude/skills/` 下时该路径不存在，Agent 照抄后得到 `No such file or directory`，再改用 `.py` 后缀又失败一次（脚本已改写为 `.mjs`）。现在示例改用 skill 基目录下的绝对路径形式。
- 路径枚举关闭重命名探测。`stagedPaths` 与 `commitPaths` 此前用 `--name-only`，Git 默认把重命名折叠成一条新路径记录，被删除的旧路径从枚举里消失。计划外的删除一旦折进一次重命名就逃过范围检查，最终只报「树不匹配」，真实原因被掩盖，且提交已进历史。现在返回 `patch_scope_mismatch` 并指出计划外的路径。
- 块标量首行按语法识别。此前只认 `|` 一种写法，`|-` 与 `|+` 退化成字面量字符串：`subject: |-` 会通过非空校验，产出一条标题为 `|-` 的提交，`verification` 仍报 `verified`。现在 `|` `|-` `|+` 都受支持，折叠写法 `>` 与畸形首行（如 `|x`）显式返回 `invalid_plan`。
- 块标量报错指向正确位置。缩进不足的内容行此前静默跳出块，随后在外层报 `syntax` / 「expected '<key>: <value>'」，Agent 依提示改缩进会陷入循环。现在返回 `indent` 并指向内容行。
- 列表条目缩进不足时显式失败。`changes` 条目缩进少于四空格时，列表此前被静默截断，`changes` 变空后计划降级成文件级模式，语义拆分意图被无声丢弃并直接提交。现在返回 `indent` 并指向该条目行。
- 回归套件的跨平台假设。模式变更用例此前用 `git diff HEAD` 取补丁，Linux 上 `core.fileMode=true` 使该输出为空，用例误判为「无有效改动」；现改用 `git diff --cached`，两端行为一致。钩子拒绝用例此前漏设执行位，Linux 上 Git 忽略无执行位的钩子，提交直接成功；现补 `chmod +x`。printf 管道用例此前只找 Windows Git Bash 的固定路径，Linux 上无法运行；现按平台选 shell，并引入 `SKIP` 语义，平台不具备前提时显式跳过并记录原因，不再计为失败。
- 打包产物的跨平台分发。`scripts/package-skills.mjs` 此前经 .NET 的 `ZipFile.CreateFromDirectory` 打包，在 Windows 上把条目名写成 `references\ignore.md` 这样的反斜杠路径。按 POSIX 路径匹配的解压器在 Linux 与 macOS 上找不到这些条目，skill 装不上。现改用 `scripts/zip.mjs` 写条目名，一律用正斜杠，并去掉仅支持 Windows 的限制。

### 新增
- 新增 `references/plan-format.md`：提交计划格式的唯一权威说明，含字段表、缩进规则、多行正文写法与解析错误码。

### 文档
- `references/ignore.md` 补 Linux 与 macOS 的系统 shell 示例。原文只有 PowerShell 写法，Linux 用户照抄会因路径不存在而失败。
- `references/ignore.md` 补 `-iv` / `--ignore-verify` 章节：规则来源、候选分类、确认粒度、脚本接口、结果契约与路径安全。
- 补充 Windows 下的执行注意。bash 的 `for ... do ... done` 在 PowerShell 里是语法错误；切换工具时 shell 工作目录会保留，PowerShell 里的相对路径可能落到子目录而找不到脚本。两处都写明应在仓库根目录执行。
- 补充计划文件的推荐写法。用文件写入工具直接落 UTF-8 文件再传 `--plan-file`，避免在 PowerShell 里拼接多行字符串引入编码问题。
- 补充语义模式的委派契约：子 Agent 读同一份 SKILL.md，适用同一套补丁暂存、目标快照校验与错误码。委派只改变执行者，不改变提交边界。

## [2.8.0] - 2026-10-31

### 新增
- 新增 ez-fast 模式（`-z` / `--ez-fast`）：免除语义归类，只按文件拆分提交，并放宽规划质量级检查（文件数上限、跨模块）。单独使用等价 `-p`，不提交。Git 级检查一条不绕。
- 新增 `references/ez-fast.md`：参数语法与组合矩阵、拆分粒度与 `depends_on`、检查放宽边界、`suppressed_split` 判据、结果契约字段表、与快车道的正交关系、错误行为。
- 新增 `suppressed_split` 结果契约：结果 JSON 顶层新增 `semantic_split_disabled`（布尔）与 `suppressed_split`（路径数组），计划步骤新增可选 `suppressed_split` 字段。
- `suppressed_split` 由 Agent 侧按结构化文件增删整块启发式判定，字段本身软：允许为空、尽力而为、不保证完整，用户不应依赖它发现所有被抑制的拆分。

### 变更
- 新增 `--ez-fast` flag：语义计划遇 `--ez-fast` 返回 `invalid_plan`，拒绝发生在任何 Git 写操作之前。`--ez-fast` 与 `--fast-path` 是两个独立 flag，可同时传入。
- ez-fast 上下文下快车道判定放宽文件数与跨模块，Git 级条件不变。快车道仍只属于 `-pc`/`-pcP`，`-zp` 不走快车道。
- `-zd` / `-zi` 组合被拒绝；`-zP`、`-zl` 照常。

## [2.7.0] - 2026-10-29

### 新增
- 新增语义拆分提交模式：计划步骤可声明 `reason`、`depends_on` 和 `changes`。同一文件可以进入多个提交，每个提交只含自己声明的语义改动。
- 语义实现分三层交付：语义计划解析、精确补丁暂存、目标快照与最终一致性证明。每层独立可测，执行器组合三层。
- 新增精确补丁暂存层：用 `git apply --cached` 或 index 直写把独立补丁写入 index，不触碰工作区，不依赖交互式 `git add -p`。
- 新增 `patch_mode: content`：用 Agent 生成的中间状态文件写入 index，使 JSON、YAML 等结构化文件的相邻改动仍可按语义拆分。
- 新增目标快照层与最终校验层：执行前保存范围路径的目标树，执行后比较最终 HEAD 与目标树，并检查范围内的工作区和暂存区。不一致时返回 `target_verification_failure`。
- 新增依赖排序：按 `depends_on` 做拓扑排序，依赖成环时返回 `dependency_cycle` 并停止。
- 新增机器可读错误码：`staged_changes_present`、`invalid_plan`、`patch_apply_failure`、`patch_scope_mismatch`、`dependency_cycle`、`unsupported_operation`、`commit_failure`、`target_verification_failure`。
- 新增 `scripts/split_patch.mjs`：把 unified diff 按 hunk 边界拆成独立补丁文件，并输出源文件到补丁的 JSON 清单，使同一文件的多处改动可按语义分组。
- 新增 `references/semantic-commit.md`：语义计划格式、补丁模式、执行语义、错误码、结果契约和快车道回退条件。

### 变更
- 脚本从 Python 改写为 Node.js（ESM，`.mjs`）：`commit_plan.mjs`、`gitignore_manager.mjs`、`inspect_fast_path.mjs`，新增核心层 `gitup_semantic.mjs`。CLI 参数与 JSON 输出契约保持不变。
- 快车道检查器新增 `--plan-file`：计划含 `changes`、路径被多个步骤共享、存在依赖、存在补丁或中间状态文件、含不支持的操作时，回退快车道并报告原因。
- 语义模式下每个步骤都必须声明 `changes`。含 `files` 的步骤被拒绝，语义模式不回退到文件级暂存。

### 约束
- 执行器不运行 `git add .`、`git commit -a`、`git reset --hard` 或 checkout 清理。工作区文件在整个流程中保持不变。
- 二进制补丁、重命名和复制格式显式失败，不做猜测。
- 补丁必须由 `git diff` 生成，使上下文使用 index 表示的内容。
- 回归测试用 `GIT_TRACE2_EVENT` 追踪执行器实际运行的每条 git 命令，并比对执行前后的工作区文件哈希。安全约束由测试证明，不只由文档声明。

### 修复
- 文件级模式此前无视 `depends_on`，按计划书写顺序提交。两种模式现在都按依赖拓扑排序，成环时返回 `dependency_cycle` 并停止。
- 文件级模式现在逐步清空并复查暂存区，执行后比较最终 HEAD 与执行前的目标快照。结果新增 `verification`、`base_head`、`final_head`、`target_tree`、`final_tree`，两种模式的结果契约一致。
- 模式变更的补丁在暂存前被拒绝，返回 `unsupported_operation`。此前补丁会先落地，再因目标快照无法表达纯索引的 mode 变更而报 `target_verification_failure`，提交已进历史却报告失败。
- 语义计划的路径按字面量处理。Git 对非 ASCII 路径的八进制转义不再被误判为越界路径，中文文件名可用于语义拆分。文件名含通配符字符时不再被 pathspec 展开。
- `depends_on` 写成标量时不再被静默丢弃。执行器返回 `invalid_plan`，避免依赖顺序失效后按书写顺序提交。
- 任一步失败时把 index 恢复到 HEAD。中途失败不再把计划外内容留在暂存区。
- `git diff --cached` 执行失败时不再被当成"没有差异"。读取失败会中止执行并返回 `git_failed`。
- hunk 正文里的 `--- a/x`、`+++ b/x` 这类行不再被误当成补丁文件头。
- `clearIndex` 的兜底改用 `git read-tree HEAD`。旧兜底会删除 index 条目，而不是把 index 恢复到 HEAD。
- 提交后核对本次提交触碰的路径。钩子自行暂存计划外文件时会被检出。

### 性能
- `-pc/-pcP` 新增自适应快车道：一次聚合只读检查通过后，简单单提交不再回显完整 YAML；执行结果提供 `fast_path_used`，回退时提供 `fallback_reasons`。
- 主 `SKILL.md` 改为按模式渐进披露，将 Windows、push、ignore 的低频细节移到 `references/`，降低常用调用的上下文载入量。

### 修复
- `commit_plan.mjs` 提供 UTF-8 `--plan-file` 入口，避免 Windows PowerShell 5.1 原生管道将中文和 emoji 替换为 `?`。
- 补充 Windows 提交计划的编码使用说明和回归测试。

## [2.5.0] - 2026-08-04

### 新增
- 新增 `--sub-agent` / `-s` 完全委派模式：父智能体创建一个子智能体并同步等待，由子智能体在当前工作目录执行 `git-up -pc`。
- 支持 `-sP`、`-s -P`、`--sub-agent --push`：子智能体执行 `git-up -pcP`，沿用既有 push 重试与 fail-fast 规则。
- 支持把 `-s` 后的描述性文本传递为子智能体的强制提交边界，例如仅提交指定目录或排除指定路径。

### 约束
- 父智能体不重复 Git 调查、规划、暂存、提交或 push；子智能体创建、约束校验或执行失败时不回退为父智能体执行。
- `-s` 不与 plan、commit、discuss、modify、ignore 等其它主模式混用；只可配合 push、语言参数和描述性约束。

## [2.4.0] - 2026-07-17

### 新增
- 新增 `--ignore` / `-i`：自动识别 Node.js、Python 项目，直接创建或增量维护 `.gitignore`。
- 新增 `scripts/gitignore_manager.py`：以可测试的确定性逻辑添加 OS、依赖、缓存与已存在本地 IDE 目录的高置信度规则；每个新增分组附带中文用途说明，并输出 JSON 维护报告。
- 支持 `-i node python` 限缩技术栈，支持 `-i --add <规则> --reason <说明>` 添加具名自定义规则。
- 支持 `-i --clean` 预览 Git-up 管理区块的重复规则；仅 `-i --clean --apply` 会真正删除，且不会删除用户手写规则。

### 约束
- 默认不自动添加 `.env` / `.env.*`，用户必须通过 `--add` 显式指定。
- 日常维护只增不删并跳过等价规则，确保重复执行幂等；`--dry-run` 仅展示拟新增项。

## [2.3.0] - 2026-07-09

### 新增
- 新增 `--push` / `-P`，支持 `--commit --push` / `-cP` 与 `--plan --commit --push` / `-pcP`。
- `-pcP` 表示一步规划、提交并 push；它与 `-pc` 一样跳过 discuss/modify 复核，不等待用户二次确认。

### 约束
- `--push/-P` 只绑定提交执行模式，不支持单独 push 或 plan/discuss 阶段 push。
- push 只在网络/传输类错误失败后最多重试 3 次；认证、权限、无 upstream、non-fast-forward、protected branch、hook 拒绝等非网络错误直接停止并报告。

## [2.2.0] - 2026-07-09

### 新增
- 新增 `-l` / `--lang` 语言参数，支持 `zh`（默认）和 `en`，用于控制 YAML 计划说明、讨论问题、commit subject/body 和最终汇报语言。
- 新增 Claude Code `argument-hint`，在支持的环境中提示 `--plan/-p`、`--discuss/-d`、`--commit/-c`、`-pc` 与 `-l zh|en` 等常用参数。

### 变更
- Skill description 增补关键参数词，提升 Codex/Claude 对 `git-up` 参数用法的发现能力。

## [2.1.0] - 2026-07-09

### 新增
- 新增 `--discuss` 的 `-d` 简写。
- `--discuss/-d` 内置轻量讨论流程：围绕提交计划逐个提出 1-3 个关键问题，每问给推荐答案；沿拆分边界、文件归属/排除项、commit 顺序等决策分支推进；可调查的事实先查代码、git 状态或 diff，只把提交拆分、排除文件、顺序等决策点交给用户，达成共识前不执行提交。

### 变更
- 明确 `--plan --commit` / `-pc` 为免确认模式：生成 YAML 计划后立即按计划提交，不进入 discuss/modify，也不等待用户二次确认。
- 根 README 与 marketplace 元数据同步更新到 `2.1.0`，并修复 marketplace 中重复的 `description` 字段。

## [2.0.0] - 2026-06-26

### 破坏性 / 重构（彻底简化：去掉持久化层与脚本层，全程会话内完成）
- **诊断纠偏**：实测一次 `-p` 仍 2m49s / 9.9k token——加载的正是 v1.4.0 slim 版 SKILL.md。证明瘦身省的是**输入**，而单次成本主体在脚本测不到的三处：① Agent **输出 token**（工件多重编码）② **串行工具往返**延迟 ③ Agent **过度探索**。旧 `run_eval.py` 用输入字节对比 131KB 全量 diff（v1.2.1 已解决）自我安慰，给出「减 93%」的虚假信心
- **去掉一切落盘工件**：删除 `plan.yaml` / `step-N.*` / `guard`。计划只存于对话上下文，`-p` 把 YAML 计划直接输出到会话，不写任何文件——消除「同一份 subject/body/files 被编码多次」的根源
- **去掉脚本层**：删除 `scripts/commit.sh`、`scripts/stamp.sh`、`scripts/lib.sh` 及护栏机制。`-c` 改为**直接用 Bash 执行** `git add` + `git commit -F -`（heredoc 传多行 message）
- **`-c` 单次往返执行（性能关键）**：整份计划拼成**一个 Bash 调用**一次性跑完（含 `git log`），不逐 step 分多次调用。实测 6 步 `git add+commit` 实际工作仅 23ms，墙钟全在工具往返（每轮数秒模型推理）——逐 step 调用会把 1 次往返放大成 N+ 次（这正是旧脚本 `sh commit.sh` 单进程循环的隐性优势，简化后必须显式保留）。安全性由「只 add 计划内显式路径」结构性保证，无需单独的 `git status` 预检往返
- **删除脚本测试**：移除 `test-space/git-up-commit-sh-tests/` 与 `test-space/git-up-eval/`（所测脚本层已不存在）
- **权衡**：放弃跨会话续跑与哈希护栏过期检测，换取零工件、零脚本、零依赖的极简模型；`-p` 与 `-c` 须在同一会话内完成
- **保留**：模式集（plan/discuss/modify/commit/-pc/default）、轻量规划输入、Commit Message 类型表、拆分规则、空提交防护、fail-fast

## [1.4.0] - 2026-06-26

### 性能（真正解决 `--plan` 慢：4min/10k token → 大幅下降）
- **SKILL.md 激进瘦身**：405 行 / 20KB → 118 行 / 6.6KB（~12k → ~3.9k token，减 67%）。删除重复示例、重叠的执行序列、遗留 `{diff}` 占位「初始化指令」与冗余 rationale。SKILL.md 每次触发全量载入，这是单次调用 token 的大头
- **规划输入改轻量**：plan 阶段改用 `git status --porcelain -uall` + `git diff --stat` 获取文件清单与改动规模，**不再一次性读全量 `git diff`**；仅在需要细化某条 message 时才读个别文件的 diff
- **未跟踪文件关联改轻量启发式**：按目录/文件名就近归组，不再逐个打开未跟踪文件在 diff 里搜路径引用（旧做法是开放式读文件的时间黑洞）
- 诊断结论：`--plan` 的 4min/10k 成本在 SKILL.md 载入 + 串行工具往返 + 开放式扫描，**与脚本无关**（脚本层已是毫秒级）

## [1.3.0] - 2026-06-26

### 重构 / 简化（仍为零依赖 POSIX sh，未引入 python）
- **过期检测换护栏**：用全 diff 快照（`staged.diff`/`worktree.diff`/`status.txt` + 全套 CRLF 规范化）替换为轻量 `guard` 两值护栏 —— `HEAD sha` + 工作区树哈希（临时索引 `read-tree HEAD` + `add -A` + `write-tree`）。git 原生、零落地、无 CRLF 规范化，且**内容敏感**：能检测未跟踪文件的内容编辑与增删（旧快照与早期 diff-hash 方案均会漏检）
- **扁平单计划布局**：去掉 `current` 指针、随机 4 位 id 与 `<id>/` 子目录，工件直接落在 `$(git rev-parse --git-path git-up)/` 下；一仓一活动计划，`--plan` 直接覆写
- `scripts/snapshot.sh` → `scripts/stamp.sh`（盖章 `guard`）；`scripts/lib.sh` 改为护栏助手 `compute_guard`/`write_guard`/`assert_guard`；`commit.sh` 适配扁平布局与护栏
- 移除 `manifest.env`
- 决策背景：调查确认 `--plan` 慢的真凶是 Agent 复述大 diff（1.2.1 已修），而 python 重构唯一增量收益（消灭 step-N.* 重复）最小却要丢掉 Windows git bash 零依赖，故保留 sh，只做语言无关的简化

## [1.2.1] - 2026-06-25

### 新增
- 新增 `--plan --commit` / `-pc` 一步模式：规划、落盘工件并立即执行提交，跳过 discuss/modify 复核，适用于信任拆分、无需中途确认的场景

### 性能 / 修复
- Plan / Modify / Discuss 阶段不再由 Agent 逐字复述 diff/status 写快照，改为执行 `scripts/snapshot.sh` 用 git 重定向生成 `staged.diff` / `worktree.diff` / `status.txt`，消除大 diff 复述带来的耗时主体
- 快照改由脚本生成后，与 `--commit` 阶段比对必然字节一致，修掉手工复述快照易与 git 输出不一致而误判 stale 的隐患
- 新增 `scripts/lib.sh`：抽取 `normalize_snapshot` / `write_snapshot`，供 `commit.sh` 与 `snapshot.sh` 共用，避免规范化规则漂移
- 新增 `scripts/snapshot.sh`：纯 POSIX、零依赖，定位 active 计划目录后落盘三份规范化快照

## [1.2.0] - 2026-06-25

### 变更
- 修复 `step-N.files` 末行无换行时最后一个文件不会进入 `git add` 的问题
- 修复 Windows/PowerShell 文本写入导致快照 CRLF/LF 差异或空 diff 被写成 CRLF 空行时的误判
- 新增参数缩写：`--plan` 可用 `-p`，`--commit` 可用 `-c`
- `--plan` 阶段立即持久化 `plan.yaml`、快照文件与编译后的 `step-N.msg/files`
- `--discuss` / `--modify` 在可见计划变化时同步更新磁盘计划工件
- `--commit` 改为只校验并执行已落盘计划，工件缺失或过期时拒绝执行，不再重建计划
- 计划工件目录迁移到 `git rev-parse --git-path git-up` 下的 `current` + `<随机4位>/` 结构，避免仓库根 `tmp/` 与 `.gitignore` 污染

## [1.1.0] - 2026-06-25

### 变更
- `--commit` 模式改为「编译中间产物 + 调用内置脚本」方式，不再逐步调用工具
- 新增内置脚本 `scripts/commit.sh`：纯 POSIX sh、零依赖，逐 step 执行 git add + git commit
- 中间产物存于 `<repo-root>/tmp/git-up-<hash4>/`，按项目本地 + HEAD hash 双重隔离，支持多项目并行
- `step-N.msg` 存 message 原文（`git commit -F`）、`step-N.files` 存文件清单（逐行 add，含空格安全）
- fail-fast + 每步成功即删，支持断点续跑；空提交自动跳过；全部成功清空批次目录
- 自动向 `.gitignore` 追加 `/tmp/git-up-*/`（去重）
- 兼容 Windows git bash 执行

## [1.0.0] - 2026-04-08

### 新增
- 支持多模式提交：plan、discuss、modify、commit
- 合并了原有的 git-commit 和 gitcommit 功能
- 支持 YAML 格式的提交计划输出
- 支持与用户讨论和修改提交计划
- 支持直接执行 git commit

### 初始版本
- 从 git-commit 和 gitcommit 合并而来
