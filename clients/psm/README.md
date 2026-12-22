# PSM npm 客户端

`@ccwq/psm` 提供 PSM 单文件 CLI 和本机 Memory 查看器。需要 Node.js 22+，不需要安装 Skill 或启动 MCP。

```sh
npx @ccwq/psm read
npx @ccwq/psm --view-memory
```

需要常用时安装 `psm` 命令：

```sh
npm install -g @ccwq/psm
psm library-status
psm --view-memory
```

也可在 npm 项目中安装依赖（`npm install @ccwq/psm`），再用 `npx psm --view-memory`。在目标项目根运行，或用 `--project-root <目录>` 明确指定。命令与参数见[仓库参数速查](https://github.com/ccwq/ccwq-skill-list#psm)。旧项目级 MCP 不会自动移除，见[旧配置清理](https://github.com/ccwq/ccwq-skill-list/blob/master/skills/psm/README.md#清理旧-mcp-配置)。

## 5.0.0 迁移说明

`@ccwq/psm` 5.0.0 起，裸 `recall` 默认输出**精简纯文本**，不再输出 JSON 包装。既有脚本与集成须在 `--` 前显式加 `--json` 保留旧 JSON 契约；需要精简首轮时直接消费默认纯文本，不要把详细 JSON 送入模型再自行过滤。需要候选定位用 `--list`（与 `--json`、`--wiki-page` 互斥），需要 Wiki 正文用同一查询与模式加 `--wiki-page <link>`。

```sh
psm recall -- "zgo的证书怎么续签"        # 5.0.0 默认：精简纯文本
psm recall --json -- "zgo的证书怎么续签"   # 旧 JSON 契约
psm recall --list -- "zgo的证书怎么续签"   # 候选简表
```

存储格式、记忆内容与命令集合不变；本次只变更 `recall` 的输出接口。

## 与 Skill 的关系

Skill 是唯一源码。`npm --prefix clients/psm run build` 将 Skill 已有的单文件运行时复制到 `vendor/`，不重新编译。`prepack` 自动调用 `build`，`postpack` 清理 `vendor/`。改动 Skill 源码后，先更新 Skill 运行时，再打包。

版本号来源是 `skills/psm/scripts/version.mjs`。打包时核对本目录 `package.json` 的 `version` 与其一致；用 `node clients/psm/scripts/stage.mjs --sync-version` 同步。

npm 包不提供 Skill 提示词。需要 `/psm` 或逐问策展时，安装 [PSM Skill](https://github.com/ccwq/ccwq-skill-list#psm)。

## 本地验包与发布

从仓库根运行：

```sh
npm pack ./clients/psm
npx --yes --package ./ccwq-psm-<version>.tgz -- psm --help
```

打包被中断时，用 `node clients/psm/scripts/stage.mjs --clean` 清理有标记的暂存目录。

取得发布授权后，运行 `npm --prefix clients/psm run release`。它执行 `npm publish`，并触发打包流程。若要发布刚验过的 tarball，而不是重新打包，运行 `npm publish ./ccwq-psm-<version>.tgz --access public`。打包命令不会登录或发布。
