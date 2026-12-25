<!-- <psm-store version="1" next_id="0035" group_dimension="" /> -->
<!-- <psm id="0001" type="pitfall" status="active" positive="0" negative="0" created_at="2026-08-11T15:41:36Z" last_scored_at="" /> -->
`.env` 的反斜杠续行必须在执行 `KEY=value` 校验前合并物理行。对逗号分隔的清单，续行处仍需保留分隔符，例如 `aria-filedown,\` 后接下一行；否则会拼成错误的单个名称（如 `aria-filedowndeep-investigation`）。

<!-- <psm id="0002" type="experience" status="active" positive="0" negative="0" created_at="2026-08-11T15:42:08Z" last_scored_at="" /> -->
修改 `scripts/sync-main-skill-manifest.mjs` 的 `.env` 解析行为时，应通过 CLI 与临时 `.env` fixture 验证，而不是直接测试内部函数。反斜杠续行回归至少覆盖普通 LF，以及多段续行配合 Windows CRLF 的场景。

<!-- <psm id="0003" type="pitfall" status="active" positive="0" negative="0" created_at="2026-08-11T15:42:38Z" last_scored_at="" /> -->
Windows PowerShell 5.1 将含中文或 emoji 的 YAML 通过 here-string 管道传给原生命令（例如 `@''...''@ | python`）时，默认 `$OutputEncoding=US-ASCII` 会在 Python 接收前把非 ASCII 字符替换为 `?`，导致 Git 提交信息不可恢复地损坏。执行 git-up 的提交计划时，应优先以 UTF-8 文件传入 `commit_plan.py --plan-file`；不要依赖 `[Console]::OutputEncoding`，它不控制 PowerShell 到原生命令的对象管道编码。

<!-- <psm id="0004" type="fact" status="active" positive="0" negative="0" created_at="2026-08-11T16:01:36Z" last_scored_at="" /> -->
本项目新增 `agent-human-debug` Skill 时，规范名称以其 `SKILL.md` frontmatter 的 `name` 为准，目录放在 `skills/agent-human-debug`；根 README 需要同时更新“可用 Skill”索引和“参数速查”，`.claude-plugin/marketplace.json` 需要增加对应的 `name`、`source`、`description`、`version`、`category` 条目。2026-08-12 已验证该 Skill 的 `SKILL.md`、`README.md`、reference 文件存在，marketplace JSON 可解析，`npm run sync:main-skills` 执行成功。

<!-- <psm id="0005" type="fact" status="active" positive="0" negative="0" created_at="2026-08-12T01:38:16Z" last_scored_at="" /> -->
`agent-human-debug` 的未知环境首轮固定返回 CMD 与 Bash 两段只读探测脚本，不返回 PowerShell。脚本采集最小环境基线，使用 `run_id` 和随机临时文件保留处理后结果；剪切板失败时输出终端并保留临时文件。`REDACTION_REVIEW` 不自动写剪切板，改为终端和临时文件输出并提示人工审查。收到结果后固定进入“二次检查敏感信息 → 确认环境基线 → 只读调查 → 规划 → $grill-me 需求讨论”。2026-08-12 已用 Git Bash 真实运行 Bash 段（退出码 0）并用 cmd.exe 真实运行 CMD 段（退出码 0）；`git diff --check`、README 链接和 marketplace JSON 校验均通过。

<!-- <psm id="0006" type="fact" status="active" positive="0" negative="0" created_at="2026-08-12T02:44:19Z" last_scored_at="" /> -->
在本仓库纳入一个完整外部 Skill 包时，保留其 `SKILL.md` 和被该文件相对引用的辅助文档/agent 元数据；同步根 `README.md` 的“可用 Skill”索引与“参数速查”，并在 `.claude-plugin/marketplace.json` 添加 `name`、`source`、`description`、`version`、`category`。2026-08-12 导入 `tutor-man` 时，源 zip 与 `skills/tutor-man` 五个文件 SHA-256 一致，README 链接、Marketplace JSON、`npm run check:main-skills` 和 `git diff --check` 均通过；未将该 Skill 加入 `.env` 的 `MAIN_LIST`，因此不改变主分组。

<!-- <psm id="0007" type="fact" status="active" positive="0" negative="0" created_at="2026-08-12T02:52:31Z" last_scored_at="" /> -->
`tutor-man` 的默认输出语言为中文；代码、命令、API 名称、文件路径和必要技术术语保留原文，用户明确指定其他语言时切换。该规则位于 `skills/tutor-man/SKILL.md` 的 Language 段，并同步到根 `README.md` 参数速查注意事项及 `.claude-plugin/marketplace.json` 描述。2026-08-12 已通过规则断言、Marketplace JSON 解析、`npm run check:main-skills` 和 `git diff --check`。

<!-- <psm id="0008" type="constraint" status="active" positive="0" negative="0" created_at="2026-08-12T06:37:20Z" last_scored_at="" /> -->
已验证约束：分析 ChatGPT Web 的 `/backend-api/*` 请求时，只能在已登录、既有 ChatGPT tab 上清空 network log 后执行对应可见 UI 操作，再以实际 network requests 和渲染结果建立关联；不得直接请求、重放或保存后台请求数据。当前 tab 曾展示 sidebar 的 Projects、Show more 和 Chats；2026-08-12 刷新时出现 `net::ERR_CONNECTION_CLOSED`，因此具体 snorlax/sidebar 响应仍待网络恢复后由真实 tab 请求复核。

<!-- <psm id="0009" type="experience" status="active" positive="0" negative="0" created_at="2026-08-12T07:40:14Z" last_scored_at="" /> -->
已验证：`project_locator.py` 在当前已登录 ChatGPT tab 上可从 sidebar 定位并打开 `agents-op`、`foo`、`teck`、`Gu0F1`、`emig`，每次返回真实 `/project` URL 及 `project_url`、`project_title`、`project_composer` 三项证据；对同一主页重复调用幂等成功。不存在项目、非 ChatGPT tab、失效 tab 均返回 `ok=false`/退出码 1，且不改动原页面 URL。该结论依赖当前 ChatGPT UI DOM，selector 仍需后续实时复核。

<!-- <psm id="0010" type="fact" status="active" positive="0" negative="0" created_at="2026-08-20T02:06:51Z" last_scored_at="" /> -->
本次已验证：agent-human-debug v2 采用环境优先、最小 probe、统一 debug_report（SUMMARY/EVIDENCE/NEXT）、先脱敏后 clipboard-first 回传；剪切板失败时回退到终端和随机排他临时文件。新增 environment-detection、probe-contract、debug-report-protocol、sanitization 参考，并以 Node 离线契约测试覆盖关键边界。提交 66f3ba0；目标测试、主 Skill manifest 测试、仓库现有 Python 回归、JSON 与空白检查通过。check:main-skills 仍会因用户已有 .env 漂移报告不同步，不应擅自同步。

<!-- <psm id="0011" type="fact" status="active" positive="0" negative="0" created_at="2026-08-22T13:06:52Z" last_scored_at="" /> -->
已验证：仓库新增 scripts/package-skills.mjs，Windows 下通过 PowerShell/.NET ZipFile 将 skills/*/SKILL.md Skill 分别打包到 skill-zips/<name>.zip；pnpm run zip 已成功生成当前 25 个 Skill 压缩包，zip 内以 Skill 内容为根，同名包覆盖且不会删除其他旧包。pnpm run test:package-skills 离线测试通过。

<!-- <psm id="0012" type="fact" status="active" positive="0" negative="0" created_at="2026-09-04T08:15:16Z" last_scored_at="" /> -->
已验证：ccwq-skill-list 的 subagent-router 新增 --fast/-f。fast 仅绕过用户 okok 确认等待，route-decision.mjs 通过 fast=true 可执行但仍校验模型、Luna 派生限制、delegation envelope、深度、数量和并发；根 README、skill README、协议引用与 marketplace 已同步，专用回归 16/16 通过。

<!-- <psm id="0013" type="fact" status="active" positive="0" negative="0" created_at="2026-09-30T08:19:22Z" last_scored_at="" /> -->
已验证：2026-09-30 将 `rd-tencent/.agents/skills/bash-completion` 纳入 ccwq-skill-list 的做法可复用为“完整外部 Skill 包纳入”流程：整目录复制到 `skills/bash-completion`（36 个源文件 SHA-256 与源目录逐一比对一致），再新增 `CHANGELOG.md`（1.0.0）；同步根 README 的「可用 Skill」索引行与「参数速查」小节（探针 `scripts/probe-bash.sh`、验证器 `python3 scripts/verify-pty.py --tests/--timeout/--user-config`），并在 `.claude-plugin/marketplace.json` 添加 `name`/`source: ./skills/bash-completion`/`description`/`version: 1.0.0`/`category: devtools`；未加入 `.env` 的 `MAIN_LIST`，因此 `plugin.json` 不变且 `node scripts/sync-main-skill-manifest.mjs --check` 仍输出 `MAIN_SKILL_MANIFEST_VALID`。`skills/bash-completion` 内部存在反向引用 `references/*.md → ../evals/*`（container-lab/*.py、test_verify_pty.py、validation.md、musl-validation.md），故 evals 不能整体裁剪，否则断链；`evals/musl-evidence` 与 `evals/podman-evidence` 无任何引用但按源目录原样保留。`node scripts/package-skills.mjs --skill bash-completion` 生成 `skill-zips/bash-completion.zip` 后 zip 总数 27→28；README 全部详情链接存在、marketplace JSON 可解析、`git diff --check` 通过。提交 14b18c2 前的最终一致性核对为：磁盘 28 个 skill、README 索引 28 行、zip 28 个、marketplace 27 条。

<!-- <psm id="0014" type="pitfall" status="active" positive="0" negative="0" created_at="2026-09-30T08:19:22Z" last_scored_at="" /> -->
已验证避坑：`test-space/package-skills/run_tests.mjs` 在干净 HEAD（6f8e6ff）上就失败，与新增 skill 无关；根因是第 33 行在 PowerShell 里用 `$_.FullName.Substring('<JS 侧前缀>'.Length + 1)` 去掉临时目录前缀，而 Node 的 `os.tmpdir()` 在 Windows 上返回 8.3 短名，PowerShell 展开的 `FullName` 是长名，两者长度差使截取偏移 4–5 个字符，断言得到 `nded\SKILL.md`。凡在 Windows 下用 Node 计算路径前缀、再用 PowerShell 做子串截取的测试都会踩这个坑；应改用 `Resolve-Path`/`Convert-Path` 取得实际前缀后做 `.Replace()`，或先 `[System.IO.Path]::GetFullPath()` 归一化，不要用 `Substring(长度差)`。另：本项目 `core.autocrlf=true` 且无根 `.gitattributes`，新纳入含 `.sh`/`.py` 的 skill 时 Git 会提示 “LF will be replaced by CRLF”；索引与提交对象仍是 LF，但若在 Linux 侧以工作区副本执行 `probe-bash.sh` 需确认无 CR。

<!-- <psm id="0015" type="fact" status="active" positive="0" negative="0" created_at="2026-09-30T08:33:04Z" last_scored_at="" /> -->
已验证：2026-09-30 补齐 rd-mode 的索引断档。rd-mode 此前已存在于磁盘 `skills/rd-mode`（`.env.example`、`CHANGELOG.md`、`README.md`、`SKILL.md` 四个文件均入库，`skill-zips/rd-mode.zip` 也含全部四个文件）、根 README 的「可用 Skill」索引与「参数速查」，唯一缺口是 `.claude-plugin/marketplace.json` 没有对应条目，且 `.env` 的 `MAIN_LIST` 未包含它。已按 CHANGELOG 最新版本 `1.1.0` 与 `category: devtools` 补入 marketplace（plugins 27→28），并把 `rd-mode` 追加进 `MAIN_LIST`（16→17），`plugin.json` 由 `node scripts/sync-main-skill-manifest.mjs` 重新生成而非手工编辑。可复用的索引一致性核对口径：磁盘 `skills/<name>/SKILL.md` 数量、`marketplace.json` 的 plugins 数量、`skill-zips/*.zip` 数量三者必须相等，README 索引不得缺行；`MAIN_LIST` 只决定 `plugin.json` 的主分组，与 marketplace 条目相互独立，容易只补一处。提交 d09191f，`sync-main-skill-manifest.mjs --check` 输出 `MAIN_SKILL_MANIFEST_VALID`。

<!-- <psm id="0016" type="experience" status="active" positive="0" negative="0" created_at="2026-10-22T03:18:55Z" last_scored_at="" /> -->
维护带模板的 Skill CLI 时，将 assets 中的模板文件作为唯一来源，按脚本安装位置解析路径，缺失时显式报错，避免内联模板与资源文件双份维护；并在校验脚本里加机械比对，防止模板/版本等双份来源静默漂移。修改输出路径后，同时核对实际路径、README 和 CLI help；argparse 的子命令摘要在父命令 --help 中，应检查正确层级，不能仅检查子命令 --help。来源：findings.md 的 lite-team 改进记录；静态核验 skills/lite-team/scripts/bbs.py 已采用外置模板，实际 BBS 路径与父级 help 已一致。旧 help 与双模板属于已解决的历史问题，不是待修缺陷。

<!-- <psm id="0017" type="experience" status="active" positive="0" negative="0" created_at="2026-10-22T03:18:55Z" last_scored_at="" /> -->
Windows 下若初始化契约要求生成文件与模板字节完全一致，优先用 Path.read_bytes()/write_bytes() 复制；默认文本写入可能把 LF 转成 CRLF。字节比较应在 init 完成后、add/archive 等业务修改前进行，否则内容变化会干扰换行问题判断。普通文本编辑并非一律要求 bytes。来源：findings.md 与 progress.md 的历史换行故障记录；静态核验 skills/lite-team/scripts/bbs.py 的模板加载与初始化已使用 bytes。此次未重跑初始化测试，不将历史通过记录当作当前运行证据。

<!-- <psm id="0018" type="experience" status="active" positive="0" negative="0" created_at="2026-10-22T03:18:55Z" last_scored_at="" /> -->
评估 Skill 时区分管线接通、评分器有效和 Agent 语义能力：mock 成功或满分不能证明 Skill 能指导真实 Agent。SkillOpt-Sleep 的历史 lite-team tasks 未提供结构化 judge，当前本地 mock 实现可按 outcome 标签回退计分；真实评分路径解析失败也可能返回零分。因此总分为零时，应先核对任务/评分契约、原始 response、解析错误与评分理由，再归因于 Skill；摘要不暴露这些信息时，可用同类 Skill+Task 的直接调用辅助诊断，但不能替代正式评估通过。来源：findings.md；静态核验 skill-opt/lite-team-tasks.json、skill-opt/SkillOpt/skillopt_sleep/backend.py 与 __main__.py。历史直接调用成功只说明该次调用有效，不证明正式评分失败的根因；工具升级后需重新核对这些实现，不固化 backend 支持列表。

<!-- <psm id="0019" type="experience" status="active" positive="0" negative="0" created_at="2026-10-22T03:18:56Z" last_scored_at="" /> -->
设计破坏性浏览器操作时，先在浏览器 runner 初始化前验证必要参数和执行授权，再对页面提取的账号进行规范化、去重及唯一精确匹配；缺失、歧义或不匹配均应拒绝继续，审计中避免保留原始账号标识。用纯函数离线测试覆盖这些拒绝分支及脱敏，但不要把 mock 通过当作真实 DOM、账号提取或删除闭环已验证。尤其不能将 dry-run 等同于离线或无副作用：必须核对它跳过的是哪一步。来源：findings.md；静态核验 skills/gemin-mirror/scripts/session-safety.mjs、delete-current-account-sessions.mjs 及 test-space/gemin-mirror/delete-current-account-sessions.test.mjs；当前 dry-run 仍操作浏览器、进入删除菜单并写审计，仅跳过最终确认。此次未运行浏览器或测试。

<!-- <psm id="0020" type="fact" status="active" positive="0" negative="0" created_at="2026-10-28T02:05:44Z" last_scored_at="" /> -->
已验证：2026-10-28 将 `skill-zips/handoff-portable.zip`（双模式交接给普通聊天 AI）纳入 ccwq-skill-list 并完成加固。目录 `skills/handoff-portable`，含 SKILL.md、agents/openai.yaml、assets/icon.svg、references/package-format.md、references/ste-description.md、scripts/portable.py 与 CHANGELOG.md，纳入时六个文件 SHA-256 与源 zip 逐一一致；加固后脚本改为结构解析并新增 `check` 子命令，版本升到 1.1.0，目录共 7 个文件。同步根 README 的「可用 Skill」索引行与「参数速查」小节，并在 `.claude-plugin/marketplace.json` 添加 `name`/`source: ./skills/handoff-portable`/`description`/`version`/`category: collaboration`；未加入 `.env` 的 `MAIN_LIST`，因此 `plugin.json` 不变且 `node scripts/sync-main-skill-manifest.mjs --check` 仍输出 `MAIN_SKILL_MANIFEST_VALID`。交接文件的产出格式与 manifest 输入契约不变：同一份 manifest 用加固前后两版脚本生成的字节完全一致，加固前生成的交接文件仍能通过新校验，样本见 test-space/handoff-portable/fixtures/。回归测试见 test-space/handoff-portable/run_tests.py。`npm run test:package-skills` 失败与本技能无关：根因是 Windows 下 Node `os.tmpdir()` 返回 8.3 短名而 PowerShell 展开长名，测试用 `Substring` 截取前缀时偏移 4–5 字符，属已知历史缺陷。

<!-- <psm id="0021" type="fact" status="active" positive="0" negative="0" created_at="2026-10-28T03:22:26Z" last_scored_at="" /> -->
已验证：2026-10-28 完成 handoff-portable 脚本加固（规格见 .scratch/handoff-portable-hardening/spec.md）。`verify` 从纯子串匹配改为按行结构解析：六个必需段落必须成对、顺序固定、内容非空，`<skill>` 元素必须配对，模式行须与标签形态一致，代码围栏内的同名文本不再算标签；校验前把 CRLF 归一化为 LF 并接受 `\r?\n` 收尾的 footer；STE 规范改用 `<!-- ste-policy:start -->` / `<!-- ste-policy:end -->` 显式锚点提取，缺标记直接报错。新增 `check` 子命令做语义体检（portable 下技能列表为空、skill name 下约束正文被丢弃、声明范围含全文/完整但正文明显更短、源文件 mtime 晚于 captured_at、正文疑似未脱敏凭据），`build` 渲染前自动调用，警告走 stderr 不阻断产出。退出码统一为 0 成功无警告 / 2 成功有警告 / 1 失败；`build` 有警告仍退出 0。交接文件格式与 manifest 契约不变：同一份 manifest 用加固前后两版脚本生成的字节完全一致，加固前生成的交接文件仍能通过新校验（样本见 test-space/handoff-portable/fixtures/legacy-handoff.md）。回归测试 30 例见 test-space/handoff-portable/run_tests.py；仓库内 `npm run test:git-history-cleaner` 因本机缺 git-filter-repo 失败，与本次无关。

<!-- <psm id="0022" type="fact" status="active" positive="0" negative="0" created_at="2026-10-28T03:22:26Z" last_scored_at="" /> -->
已验证：2026-10-28 发现 `scripts/package-skills.mjs` 在 Windows 上经 PowerShell/.NET 的 ZipFile.CreateFromDirectory 打包，zip 条目名使用反斜杠作分隔符（如 `scripts\portable.py`、`references\package-format.md`），不是 POSIX 正斜杠。仓库现存全部 skill-zips/*.zip 都是这个形态（git-up.zip 同样如此），按 POSIX 路径匹配的解压器在 Linux/macOS 上会找不到这些条目。这是跨平台分发风险，与仓库既有的 `npm run test:package-skills` 失败（Windows 8.3 短名导致 Substring 偏移）是两个不同问题，本次未修。

<!-- <psm id="0023" type="fact" status="active" positive="0" negative="0" created_at="2026-10-29T14:18:13Z" last_scored_at="" /> -->
已验证：2026-10-29 完成 git-up 语义拆分提交（规格见当时的提交规格文档，仓库外路径不入记忆），并把该 skill 脚本从 Python 改写为 Node.js ESM（.mjs）。新增 scripts/gitup_semantic.mjs（计划模型 / 精确补丁暂存 / 目标快照 / 最终校验四层）与 scripts/split_patch.mjs（把 unified diff 按 hunk 拆成单补丁文件）；commit_plan.mjs、gitignore_manager.mjs、inspect_fast_path.mjs 保持 CLI 参数与 JSON 契约不变。语义计划步骤可声明 reason / depends_on / changes；补丁用 git apply --cached 写入 index，不触碰工作区；content 模式用中间状态文件直写 index，适用于 JSON 等相邻改动。目标快照用临时 index（read-tree 基线 + add -A 限定范围 + write-tree）构造，最终 HEAD 树必须与目标树一致，否则返回 target_verification_failure。 已验证的 Git 事实：git apply --cached 以 index 为前像而非工作区；补丁必须由 git diff 生成，否则 Windows core.autocrlf=true 下 CRLF 上下文无法匹配 index；git hash-object --stdin --path=<p> 会应用 clean filter，可让 content 模式与 git add 得到同一 blob；git apply --cached --3way 对 split_patch.mjs 产出的单 hunk 补丁同样有效；git add -- <已删除路径> 会暂存删除。 独立代码审查发现并已修复六个缺陷，全部配有先失败后通过的回归测试：(1) depends_on 写成标量被静默丢弃，导致依赖顺序失效；(2) Git 对非 ASCII 路径的八进制转义被当成真实路径，中文文件名在语义模式下误报越界；(3) 步内中途失败把已暂存内容留在 index；(4) hunk 正文里的 "--- a/x" 被误当成补丁文件头；(5) git diff --cached 执行失败被当成没有差异，整步被静默跳过；(6) clearIndex 的兜底用 git rm --cached 会删除 index 条目而不是恢复到 HEAD。修复要点：路径统一用 decodeGitPath 解码并用 :(literal) pathspec；index 相关输出改用 -z；depends_on 必须是列表否则 invalid_plan；失败路径统一 clearIndex 恢复；stagedDiffState 区分无差异与执行失败；提交后再核对本次提交触碰的路径以捕获钩子自行暂存的文件。 回归测试 63 例（test-space/git-up-commit-plan-tests 19 例 + test-space/git-up-semantic-tests 44 例）全部通过；其中用 GIT_TRACE2_EVENT 追踪执行器实际运行的每条 git 命令并比对执行前后的工作区文件哈希，证明执行器不改工作区、不用 git add . / commit -a / reset --hard / checkout。另补充两项契约测试：reason 只用于审阅、不进入提交信息；执行失败时 completed_steps 只包含真实产生的提交，供委派边界判断。 交付位于分支 feat/git-up-semantic-split，6 个提交：8de5461 新增语义拆分提交核心层、2333fe0 移除 Python 脚本实现、9982b5b 新增语义拆分提交回归测试、ec2e9a9 补充语义拆分提交文档与参数速查、64bb5e0 同步 marketplace 版本与 npm 脚本、b357770 刷新 git-up 打包产物。提交由该 skill 自身的 commit_plan.mjs 执行，每个提交只含计划显式列出的文件，工作区执行后干净。验收场景为 package.json 拆成依赖 / 格式 / 脚本三个提交，且最终 HEAD 树与执行前目标工作区字节一致。已知未做：自动 JSON/YAML 语义分解；二进制 / 重命名 / 复制补丁、模式变更仍显式失败。

<!-- <psm id="0024" type="fact" status="active" positive="0" negative="0" created_at="2026-10-31T06:30:00Z" last_scored_at="" /> -->
已验证：2026-10-31 psm 0022 描述的反斜杠 zip 条目问题已修。根因是 .NET 的 ZipFile.CreateFromDirectory 在 Windows 上用反斜杠写条目名。修法：新增 scripts/zip.mjs，自实现最小 ZIP 读写（CRC-32 + zlib deflateRaw，只用 Node 内置模块），条目名一律写正斜杠；package-skills.mjs 改用它，并去掉 Windows 平台限制，现在 Linux 与 macOS 也能打包。31 个 skill-zips 已全部重新打包，含反斜杠的条目数为 0。已验证的解包事实：Linux 上 unzip -t 报 No errors detected、unzip 解包无 warning、Python zipfile.testzip() 返回 None 且 namelist() 是正斜杠路径；Windows 上 Expand-Archive 正常解出子目录。同时修好 psm 0022 提到的另一个问题——原 test:package-skills 用 PowerShell 展开后按字符串长度截取相对路径，Windows 8.3 短路径与长路径长度不一致会错位；新测试改为直接读 zip 中央目录与条目内容，不依赖解包器。已知未做：GitHub Actions 工作流，仓库仍无 CI 配置。

<!-- <psm id="0025" type="fact" status="active" positive="0" negative="0" created_at="2026-10-31T06:30:00Z" last_scored_at="" /> -->
已验证：2026-10-31 git-up 回归套件完成 Windows 与 Linux 双端验证。已验证的跨平台 Git 事实三条：(1) Linux 上 core.fileMode=true，只改文件模式的改动不进 `git diff HEAD` 的输出（实测 0 字节），必须用 `git diff --cached` 取模式补丁；Windows 上 core.fileMode=false，同一命令两种写法都输出模式变更。(2) Linux 上 Git 忽略没有执行位的钩子，提交直接成功并提示 hook was ignored because it's not set as executable；写钩子测试必须补 chmod +x。(3) WSL 的 PATH 含 Windows 目录，能找到 powershell.exe，但那是互操作调用，与 Windows 原生参数形态和编码行为不同，Windows 专有用例必须按 process.platform 设闸，不能按「能否找到程序」判断。测试框架新增 SKIP 语义：平台不具备运行前提时显式跳过并记录原因，不计为失败。已验证的双端结果：Windows 语义 49 例与计划 30 例全通过；Linux 语义 49 例全通过、计划 29 例通过 + 1 例跳过（PowerShell 管道为 Windows 专有行为）。新增 test-space/git-up-dual-platform/run_all.mjs 作为双端验证入口，scripts/verify-linux.sh 作为 Linux 侧入口，package.json 新增 test:git-up-dual。已知未做：GitHub Actions 工作流。

<!-- <psm id="0026" type="fact" status="active" positive="0" negative="0" created_at="2026-11-06T14:52:40Z" last_scored_at="" /> -->
Claude Code 插件市场 source 相对 marketplace root（包含 .claude-plugin/ 的仓库根目录）解析，不从 .claude-plugin/ 内开始；metadata.pluginRoot 只给无 / 的裸名 source 加前缀，对 ./ 开头的 source 无效，SchemaStore schema 对 relative source 的 pattern 是 ^./；以 marketplace-reference 文档为权威。官方依据：code.claude.com/docs/en/plugins/create-marketplace.md 与 marketplace-reference.md。2026-11-06 已按此核对本仓库全部条目。

<!-- <psm id="0027" type="experience" status="active" positive="0" negative="0" created_at="2026-11-06T14:52:41Z" last_scored_at="" /> -->
ccwq-skill-list 中 npx skills add 与 Claude Code plugin marketplace 是两套独立安装链路：skills CLI 扫描仓库 skills/ 目录，不读 marketplace.json 的 source，因此旧 source 路径错误不影响 skills add 安装；README 明确插件安装未验证。判断安装问题前先分清链路，不要用目录缺失推断 skills add 失败。

<!-- <psm id="0028" type="fact" status="active" positive="0" negative="0" created_at="2026-11-06T15:17:24Z" last_scored_at="" /> -->
已验证 2026-11-06：git-up 源仓库 validateScopePaths 改用 `git ls-tree -r --name-only -z` 加 `splitNul`，取代按行拆分并 trim，修复 `core.quotePath=true` 时已跟踪的中文删除路径被误判 `invalid_plan`；回归测试置于受版本控制的 `tests/git-up/cli-paths.test.mjs`（T01–T06 共 8 用例），新增入口 `npm run test:git-up-paths`，Windows 与隔离源码副本均 8/8 通过，T01 对修复前实现仍失败。

<!-- <psm id="0029" type="fact" status="active" positive="0" negative="0" created_at="2026-11-06T15:17:24Z" last_scored_at="" /> -->
已验证 2026-11-06：Claude Code 插件保留字规则（名称以 `claude-`、`anthropic-`、`anthropics-`、`cc-plugin-` 开头即 Error）只约束插件标识符，即 marketplace 条目名与 `.claude-plugin/plugin.json` 的 `name` 字段；skill 的 `SKILL.md` frontmatter `name` 与目录名不受此限。因此 skill 名可保留 `claude-` 前缀，只需把 marketplace 条目名换成非保留字，官方依据 code.claude.com/docs/en/plugins/manifest-reference.md。

<!-- <psm id="0030" type="fact" status="active" positive="0" negative="0" created_at="2026-11-06T15:17:25Z" last_scored_at="" /> -->
已验证 2026-11-06：`claude plugin validate .` 可捕获 relative source 目录不存在（校验期不报，`plugin install` 才报 `Source path does not exist`）、条目名保留字 Error、根 `.claude-plugin/plugin.json` 缺 author 的 warning，以及各 skill README 缺 `/plugin install <name> --marketplace <owner/repo>` 安装行的 advice，advice 不影响通过结论。修复口径：source 写实际相对路径、条目名避开保留字、生成器补 author 字段、各 skill README 补安装行。

<!-- <psm id="0031" type="fact" status="active" positive="0" negative="0" created_at="2026-11-06T15:17:25Z" last_scored_at="" /> -->
已验证 2026-11-06：`.claude-plugin/marketplace.json` 修正后共 34 条，即 33 个 skill 加一个 `source` 为 `.` 的整包条目 `ccwq-skill-list`；9 条旧式 `./<name>` source 改为 `./skills/<name>`，移除指向不存在 `./plugins` 的 `metadata.pluginRoot`，因该字段对以 `./` 开头的 source 从不生效；`claude plugin validate .` 零 warning 零 advice 通过，34 条 source 全部指向存在目录。

<!-- <psm id="0033" type="fact" status="active" positive="0" negative="0" created_at="2026-12-25T10:06:20Z" last_scored_at="" /> -->
skill 版本号统一写在 SKILL.md 的 metadata.version（官方字段，string→string）；顶层 version 为遗留写法禁用。scripts/validate-skill.mjs 机械校验：缺 metadata.version 或与 .claude-plugin/marketplace.json 的 version 不一致报错误，顶层 version 告警；scripts/bump-version.py 原位更新 metadata.version 并同步 marketplace。psm 的 scripts/version.mjs 运行时读取 SKILL.md 的 metadata.version，release-info.mjs/build-runtime.mjs 内联，clients/psm/scripts/stage.mjs 读同源核对 npm 版本。2026-12-25 实测 37 个 skill 0 错误 0 警告。

<!-- <psm id="0034" type="experience" status="active" positive="0" negative="0" created_at="2026-12-25T10:06:20Z" last_scored_at="" /> -->
给规范类约束做单一来源外置（版本号写 metadata.version、模板放 assets、由脚本读取）时，必须在校验脚本里加机械比对门禁（如缺字段或与 marketplace 副本不一致直接报错），否则双份来源会静默漂移长期无人发现；本次 20 个 skill 缺 metadata.version 而 validate-skill 全绿即为例证。

