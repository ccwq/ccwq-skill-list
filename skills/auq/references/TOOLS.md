# 用户交互工具映射

以下仅供辨识，以当前环境实际暴露的工具及定义为准。

## 原生工具

- AskUserQuestion: claude-code, qoder, kimi-code, codebuddy
- AskUserForStructuredInput: codebuddy
- request_user_input: codex
- request_user_input_async: codex
- clarify: hermes
- ask_user: gemini-cli, copilot-cli, openclaw, minimax-code, openhands, keen-code, chimera
- ask_user_question: qwen-code, mistral-vibe
- question: opencode, kilo-code
- AskQuestion: cursor, continue-cli
- vscode/askQuestions: vscode-copilot
- AskUser: factory-droid
- ask_question: cline
- ask_followup_question: roo-code, zoo-code
- ask: oh-my-pi
- 交互式问答控件: chatgpt

## 扩展工具

- question, questionnaire, ask_user: pi
- ask_user: kiro-cli

## 历史名称

- ask_followup_question: cline, kilo-code

## 兼容性

工具可用性受版本、模式、模型、交互渠道及扩展影响。映射非穷举，语义等价工具亦可使用。

## 设计说明

| 项目 | 处理方式 |
| --- | --- |
| 自动触发 | 由 `description` 声明触发条件 |
| 手动触发 | 兼容宿主的 Skill 调用方式 |
| 强制约束 | 使用「必用」「方」明确优先级 |
| 渐进式披露 | 工具映射移至本文件 |
| 扩展兼容 | 不依赖固定工具名称 |
| 降级 | 等价工具 → 普通文本 |
