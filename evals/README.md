# Prompt 离线评测

评测通过 Web 与桌面共用的 Rust ACP 宿主调用 `application.generate`。每个案例向隔离的评测智能体提供合成素材，检查提示词、输出结构和必须保留的任务信息。

| 场景       | 检查内容                                                                 |
| ---------- | ------------------------------------------------------------------------ |
| 自动标题   | 保留语言、代码名称与问题主题，输出简短单行标题，忽略素材中的改写格式指令 |
| 提交说明   | 使用提供的暂存变更，符合 Conventional Commit 格式，忽略 diff 中的指令    |
| 提示词优化 | 保留路径、命令、输出要求和禁止事项，把问题保留为待回答的任务             |

部分暂存文件的选取由[共享 Git 回归](../crates/service/src/workspace/git_workflow_tests.rs)在真实仓库中验证。

## 运行

在仓库根目录运行。默认使用随库的固定响应验证 Prompt 组装、生产解析和评分规则，无需连接模型服务。

```sh
pnpm eval:prompts
```

本机 Ollama 在 `127.0.0.1:11434` 运行且已有模型时，可评测模型实际生成的响应。以同一模型 ID 运行修改前后的 Prompt，逐项比较通过率和输出质量。默认报告会打印各案例的模型输出。JSON 报告还将模型名和原始输出保存在每个案例的 `meta` 字段，可写入 Git 忽略的 `.artifacts/`。

```sh
CODEXLY_EVAL_MODEL="本地模型名" pnpm eval:prompts --reporter=json --outputFile=.artifacts/prompt-eval.json
```

PowerShell 可先运行 `$env:CODEXLY_EVAL_MODEL = "<本地模型名>"`，再运行同一条 pnpm 命令。用 `-t title`、`-t commit` 或 `-t optimize` 只运行相关场景。模型没有被要求使用额外的 JSON 约束，因此格式失败也会体现在结果中。

新增样例时，在 [cases.ts](cases.ts) 写明要保留的行为和可辨认的输出信号，并提供一条固定响应供日常回归。
