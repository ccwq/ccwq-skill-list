# PSM npm 客户端

`@ccwq/psm` 提供 PSM 单文件 CLI 和本机 Memory 查看器。需要 Node.js 22+，不需要安装 Skill 或启动 MCP。

```sh
npx @ccwq/psm --help
npx @ccwq/psm help recall
npx @ccwq/psm read --ids 0001
npx @ccwq/psm --view-memory
```

需要常用时安装 `psm` 命令：

```sh
npm install -g @ccwq/psm
psm library-status
psm --view-memory
```

也可在 npm 项目中安装依赖（`npm install @ccwq/psm`），再用 `npx psm --view-memory`。在目标项目根运行，或用 `--project-root <目录>` 明确指定。命令与参数见[仓库参数速查](https://github.com/ccwq/ccwq-skill-list#psm)。旧项目级 MCP 不会自动移除，见[旧配置清理](https://github.com/ccwq/ccwq-skill-list/blob/master/skills/psm/README.md#清理旧-mcp-配置)。

## 5.0.2 召回输出

裸 `recall` 默认输出正文纯文本；需要完整结构化数据时显式加 `--json`。`--lean` 是裸命令的同义别名，可与 `--wiki-page <link>` 同用。`--list` 只用于定位，与其他输出模式和 `--wiki-page` 互斥。

```sh
psm recall -- "zgo的证书怎么续签"        # 默认：正文纯文本
psm recall --json -- "zgo的证书怎么续签"   # 旧 JSON 契约（显式写法）
psm recall --lean -- "zgo的证书怎么续签"   # 精简纯文本
psm recall --list -- "zgo的证书怎么续签"   # 候选简表
```

存储格式、记忆内容与命令集合不变；本次只变更 `recall` 的输出接口。

## 核对入口

若帮助仍列出 `--mcp`，用 `npx @ccwq/psm --version` 核对实际版本。`npx` 可能命中全局旧版，即使在本仓库中运行也不等于执行工作树代码。要核对本地源码，请在 `clients/psm` 下运行 `node bin/psm.mjs --help`。

## 与 Skill 的关系

Skill 是唯一源码。`npm --prefix clients/psm run build` 将 Skill 已有的单文件运行时复制到 `vendor/`，不重新编译。`prepack` 自动调用 `build`，`postpack` 清理 `vendor/`。改动 Skill 源码后，先更新 Skill 运行时，再打包。

版本号来源是 `skills/psm/SKILL.md` 的 `metadata.version`。打包时核对本目录 `package.json` 的 `version` 与其一致；用 `node clients/psm/scripts/stage.mjs --sync-version` 同步。

npm 包不提供 Skill 提示词。需要 `/psm` 或逐问策展时，安装 [PSM Skill](https://github.com/ccwq/ccwq-skill-list#psm)。

## 本地验包与发布

从仓库根运行：

```sh
npm pack ./clients/psm
npx --yes --package ./ccwq-psm-<version>.tgz -- psm --help
```

打包被中断时，用 `node clients/psm/scripts/stage.mjs --clean` 清理有标记的暂存目录。

取得发布授权后，运行 `npm --prefix clients/psm run release`。它执行 `npm publish`，并触发打包流程。若要发布刚验过的 tarball，而不是重新打包，运行 `npm publish ./ccwq-psm-<version>.tgz --access public`。打包命令不会登录或发布。
