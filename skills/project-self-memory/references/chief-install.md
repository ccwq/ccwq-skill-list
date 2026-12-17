# chief-of-staff 离线安装说明

`scripts/chief-installer.mjs` 在项目内离线安装 `chief-of-staff`：本体落在 `.agents/skills/chief-of-staff`，宿主入口落在 `.claude/skills/chief-of-staff`。内容全部来自随包快照 `snapshot/chief-of-staff/`，运行期不联网、不读全局安装、不写记忆库。

## 快照

快照是上游 `mattpocock/skills` 在固定修订 `742afa6b936d17c8dcc790748840e4992edd42fa` 的两个文件，加一份同版 LICENSE。

上游已把该技能改名为 `ea`；随包快照锁定固定修订，不跟随上游改名或浮动 `main`。

`manifest.json` 是唯一事实来源：文件清单、每文件 SHA-256 与字节数、整体摘要、许可来源与 `Remember` 约定标记点。清单里 `path` 是安装后的逻辑名，`storagePath` 是随包存放名。

`storagePath` 用惰性名（`upstream/chief-of-staff-body.md`、`upstream/chief-of-staff-agents-openai.yaml`、`upstream/LICENSE`），因此递归扫描 `SKILL.md` 的宿主或安装器只会看到 PSM 自己的 `SKILL.md`，不会把随包快照当成独立顶层 skill。

## 三段式安装

安装分三段，每段有明确的完成判据。

### 1. 计划（只读）

```js
import path from 'node:path';
import { loadManifest, planInstall } from './scripts/chief-installer.mjs';

const snapshotRoot = path.join(skillRoot, 'snapshot', 'chief-of-staff');
const manifest = loadManifest(snapshotRoot);
const plan = planInstall({ projectRoot, snapshotRoot, manifest, lockFiles });
```

计划不写任何文件。读 `plan.snapshot.ok`、`plan.conflicts`、`plan.actions` 三个字段：

- `plan.snapshot.ok === false`：快照校验失败，`plan.snapshot.errors` 点名具体文件。**完成判据**：把 `errors` 逐条报给用户并停止安装，不联网补件、不改上游本体。
- `plan.conflicts`：需要用户决策的冲突，每项带 `id`、`kind`、`options`、`diff`、`textDiff`、`sourceGap`。
- `plan.actions`：不需要决策的动作（新建本体、补缺项、建立入口）。

计划还带两个指纹，用于执行阶段判定计划是否过期：`plan.site`（项目现场指纹）、`plan.manifestFingerprint`（清单指纹）。

### 2. 决策

对每个 `plan.conflicts` 项取 `id`，在 `decisions` 里给出 `options` 中的一个取值。**每个冲突都必须显式决策**：缺省、拼错、指向不存在的冲突一律被拒。

| 冲突 `kind` | 含义 | 可选 |
|---|---|---|
| `entry-migration` | 只有宿主侧实体目录 | `migrate` / `reject` |
| `body-modified` | 本体与快照不一致 | `keep` / `reject` |
| `entry-modified` | 入口实体副本与本体分叉 | `keep` / `reject` |
| `body-link-elsewhere` | 本体槽位是链接且指向别处 | `replace` / `reject` |
| `entry-link-elsewhere` | 入口是链接但未指向项目内本体 | `replace` / `reject` |
| `body-invalid` / `entry-invalid` | 槽位被普通文件占用 | `replace` / `reject` |

这份可选值来自模块导出的 `CONFLICT_DECISIONS`，与执行阶段的校验用同一份数据，不存在「文档说能选、代码不接受」的分叉。

实体目录**没有** `replace`：替换实体目录等于递归删除用户内容，风险不可接受。被拒绝的动作只能 `keep`（保留现状）或 `reject`（整体不执行）。链接与普通文件占位可以 `replace`，删除的是链接本身与那一个文件，不触碰链接指向的目标。

`sourceGap` 非空表示锁文件里没有与该副本摘要匹配的可信来源条目。摘要匹配且来源可核实的安装优先复用（`reuseReason: verified-source`）。

### 3. 执行与验收

```js
const applied = applyPlan(plan, { decisions });
const report = verifyInstall({ projectRoot, manifest });
```

`applyPlan` 分两段：**预检零写入 → 执行**。预检把下面这些全部核对一遍，任何一项不通过就整体放弃，本体与入口都不落地：

1. 快照在计划后仍然完好，且整体摘要未变。
2. 清单对象在计划后未被改动。
3. 项目现场与计划时一致（否则报「计划已过期」，要求重新计划）。
4. 两个写入目标物理落在项目内；父目录是指向项目外的链接时报「项目外」。
5. 每个冲突都有落在 `CONFLICT_DECISIONS` 白名单内的显式决策。
6. 决策键必须对得上真实冲突。

预检通过后才开始执行，执行阶段的写入一律独占：目标已存在就报错，绝不覆盖既有内容。

`applyPlan` 返回 `applied`（已执行动作）、`pending`（未决或被拒冲突）、`errors`。预检未过时 `pending` 非空且 `applied` 为空。

**完成判据**：`verifyInstall` 的 `ok === true`，且 `entries.entry.mode` 为 `link` 或 `copy`；`link` 时 `entries.entry.insideProject === true` 且 `resolvedPath` 指向 `.agents` 本体。

## 入口链接与复制退化

入口优先建链接：Windows 用目录联接（junction），其他平台用符号链接。链接失败时，仅当错误码属于 `EPERM` / `EACCES` / `ENOTSUP` / `ENOSYS`（系统不允许建链接）才退化为整目录复制，且仅在目标缺失时复制。

权限以外的错误（如 `EEXIST`）直接报错并保留已成功的部分，不触发覆盖。

跨设备迁移（`EXDEV`）不做「复制后递归删除源目录」这种回退，直接报错并请用户手动移动。

## 复用与重跑

- 入口已是指向项目内本体的链接：判定为复用（`reuseReason: linked-to-body`），不产生动作。
- 入口是内容相同的实体副本：判定为复用（`identical-copy`），不强制改回链接。
- 本体内容与快照一致但缺文件或缺 LICENSE：只补缺项（`fill-body`），不覆盖已有内容。
- 安装中断后重跑：重新计划后只列出仍缺的动作，已成功部分保持原样。

## 实测与模拟的差别

以下判据区分「真机跑过」与「测试注入」：

| 场景 | 性质 |
|---|---|
| 目录联接创建、入口指向项目内本体、复制后内容完整 | 实测（Windows 本机） |
| 本体与入口的 `Remember` 约定兼容性判定 | 实测 |
| 链接被拒后退化为复制 | 模拟（注入 `EPERM`） |
| 非权限类链接错误不触发复制 | 模拟（注入 `EEXIST`） |
| 安装中断后重跑只补缺项 | 模拟（注入 `failAt`） |
| 非 Windows 平台的符号链接分支 | 未覆盖（本机为 win32，判定仅依据 `process.platform`） |
| 上游修订与 LICENSE 的字节级溯源 | 实测（固定修订 blob 交叉核对） |

跑回归：

```bash
node --test skills/project-self-memory/tests/chief-installer.test.mjs
```

测试只在临时目录里造隔离项目副本，用完即删；不写全局安装、不改用户记忆库。

## 许可

随包快照与安装副本各带一份上游 MIT 全文（`Copyright (c) 2026 Matt Pocock`）。许可单独验收：`verifyInstall` 检查两个入口都有 LICENSE 且字节与清单一致。许可随附不代表上游背书该技能。
