# `@codexly/ui`

维护电脑 Web、移动浏览器与桌面应用共用的 React 19 UI 组件库，基于 Tailwind CSS 4、Radix UI / Base UI、CodeMirror 6、Shiki、`@pierre/diffs`、Streamdown 与 `@tanstack/react-virtual` 构建。

- `src/core/`：通用工作台与交互组件，包括分屏工作区、文档标签与文本编辑器、右栏检查器（项目 / 变更 / 历史 / 上下文）、ACP 设置与目录面板、ACP 定时计划编辑器、跨智能体接续确认、子代理详情、Git 提交工作区与常用提示词设置。
- `src/agent/`：聊天消息、操作组、工具富内容（`acp-tool-content.tsx`）、流式 Markdown 与代码高亮等 AI Elements 组合组件（来源与适配规范见 [AI_ELEMENTS.md](AI_ELEMENTS.md)）。

组件通过注入的翻译和平台端口运行，不直接依赖 `@codexly/client` 或 Tauri API。
