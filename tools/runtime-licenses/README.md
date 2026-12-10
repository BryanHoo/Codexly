# 桌面 ACP 宿主许可

`tools/build-acp-runtime.mjs` 会随桌面 ACP 宿主在 `resources/runtime/licenses/` 下分发以下第三方许可：

- `BUN-LICENSE.md`：由本目录源文件 `bun-LICENSE` 复制生成，来自 [Bun Canary b05d24ecf](https://github.com/oven-sh/bun/blob/b05d24ecfe2b2e7e80b80746d173f9dbf7e11564/LICENSE.md)，包含依赖许可与 JavaScriptCore 重新链接说明。
- `ACP-SDK-LICENSE`：从工作区锁定的 `@agentclientprotocol/sdk` 包内 `LICENSE` 复制生成。

宿主源码位于 `packages/provider-acp/src/main.ts`，可通过 `tools/build-acp-host.mjs` 使用工作区锁定的 Bun 重新编译。具体 ACP 智能体通过应用目录按需安装，不随桌面包内置。
