# 共享客户端 SDK

## 位置与职责

`packages/client/src/http-client.ts` 及相关模块封装业务调用，`event-client.ts` 和 `websocket-reconnect.ts` 处理解码、序列缺口与重连。`runtime/` 负责各端使用的缓存、订阅与视图同步。浏览器与桌面共享这套实现，见 [Client README](../../../../packages/client/README.md)。

## 契约与检查项

- [ ] 内部可以依赖 Protocol 和 Frontend Core。不得导入服务、宿主、应用或工作台实现。
- [ ] 请求 / 响应与 Protocol 同步，保留错误映射、会话身份、幂等键和取消信号，异常输入在解码边界校验。
- [ ] 事件重连保持会话身份、序列与 checkpoint 一致。每条连接上报当前任务视图集合，重连后重新登记。销毁只释放自己的引用、监听与重试计时器。
- [ ] 执行 `pnpm exec vitest run packages/client/src`、`pnpm typecheck`、`pnpm lint:architecture`；跨传输变化补充 Server 路由和 Web 工作流验证。

端到端边界见 [跨层契约](../../guides/cross-layer-thinking-guide.md)。
