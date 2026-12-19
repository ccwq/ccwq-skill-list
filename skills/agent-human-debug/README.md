# agent-human-debug

一个跨平台的人机协作故障诊断 Skill：Agent 负责最小化取证与证据分析，人类以低成本执行单段命令；结果先脱敏，再优先复制到剪切板回传。


## 安装

从插件市场安装（需先把本仓库加为 marketplace）：

```text
/plugin install agent-human-debug --marketplace ccwq/ccwq-skill-list
```

或用 skills CLI 安装：

```bash
npx -y skills add https://github.com/ccwq/ccwq-skill-list --agent claude-code --skill agent-human-debug
```


## 使用方式

将整个目录放入支持 Skills 的目录，或把 `SKILL.md` 作为技能入口加载。

核心能力：

- 环境适配：用当前 Shell 和已知事实直接取证；切换执行端时只刷新受影响的事实
- 最小 probe：environment、filesystem、process、network、application、configuration、logs、security 八类证据采集
- 统一 `debug_report`：`SUMMARY`、`EVIDENCE`、`NEXT` 三段，便于直接回传和继续分析
- 脱敏后优先用剪切板回传；不可用时走终端，必要时写入临时报告
- 平时直接粘贴命令；只有长脚本粘贴不可靠时，才先保存并校验，再独立执行
- 动态主线/支线轮次管理
- 截图补充证据
- 修改风险分级和授权
- 子智能体内部并行调查/复核
- 验证后才允许宣布问题已解决

按需参考：

- [环境识别与执行适配](references/environment-detection.md)
- [Probe 模块契约](references/probe-contract.md)
- [debug_report 协议](references/debug-report-protocol.md)
- [诊断输出脱敏规范](references/sanitization.md)
- [平台脚本与剪切板模式](references/platform-and-script-patterns.md)
