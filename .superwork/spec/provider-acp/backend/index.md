# 共享 ACP 适配器与桌面宿主

Web 和桌面通过 [Rust 宿主](../../../../crates/acp-host/src/main.rs)接入共享 ACP 运行时。[CodeFree O 适配器](../../../../crates/codefree-o-acp/src/main.rs)使用 Rust ACP SDK 并[独立发包](../../../../packages/codefree-o-acp/README.md)。

## 契约与检查项

- [ ] Web 与桌面共用 ACP v1 会话、历史、队列和 Agent 配置逻辑。可选能力以握手结果为准，提交结果未知时保留原提交记录。参见 [ACP 存储与恢复约束](../../core/shared/index.md#acp-生产存储与恢复)。
- [ ] 改动共享接口时核对 Web CLI 和桌面宿主。改动宿主请求或响应时同步核对 Rust 客户端的参数校验、请求身份和错误语义。
- [ ] 首次托管安装和卸载后重装时，Codex、Claude 和 OpenCode 从 ACP 官方目录解析稳定版，Antigravity 读取 Google 的平台发布清单。版本查询失败时返回安装错误，用户可重试。回归入口为 `agent-catalog.test.ts`。
- [ ] 托管 npm 安装和更新提供当前下载包的实际字节进度。Web 与桌面在已知总大小时显示真实百分比，仅有已下载字节数时显示下载大小和滑动进度条。下载或安装阶段没有字节数据时显示明确标为估算的百分比，实际数据可用后立即切换。其他阶段显示状态文字。回归入口为 `agent-installer.test.ts` 和 `acp-catalog.browser.test.tsx`。
- [ ] CodeFree O 的安装和更新以当前 Codexly 内置适配器验证过的固定版本为准。安装新版 Codexly 后，只有已启用且安装版本较旧的 CodeFree O 才显示升级提醒。本机安装使用原生 CLI 升级并核验原入口的版本，托管安装原子发布新运行时。已打开的任务在下次发送时使用新版本恢复原会话。发送失败的原生提示通过 ACP 会话通知和回合错误转发。回归入口为 `agent-catalog.test.ts`、`crates/acp-host/tests/stdio.rs` 和 `crates/codefree-o-acp/tests/stdio.rs`。
- [ ] CodeFree O 恢复历史时沿用原会话 ID，挂起的首发默认配置在发送时处理。历史请求取消或超时后释放任务锁，允许归档和删除。回归入口为 `crates/acp-host/tests/stdio.rs`。
- [ ] 切换到已有本地历史的 CodeFree O 任务时，首屏摘要先交付已保存的正文和检查点。补齐不完整历史及旧工具详情的原生回放在后台执行，缺少本地正文时继续从原会话恢复。回归入口为 `crates/acp-host/tests/stdio.rs`。
- [ ] CodeFree O 收到原生停止确认后结束事件流，并保存已投影的中断回合。已受理回合持续静默时核对原生会话状态，只有确认空闲才按中断收尾。回归入口为 `crates/codefree-o-acp/tests/stdio.rs`。
- [ ] Antigravity 显示实际 CLI 版本。从 Google 的平台发布清单检查更新，本机安装调用 `agy update`，托管安装用发布清单的 SHA-512 校验并原子发布。升级后复用原会话 ID。回归入口为 `agent-catalog.test.ts` 和 `crates/acp-host/tests/stdio.rs`。
- [ ] 在仓库根目录执行 `cargo test --locked --manifest-path crates/Cargo.toml -p acp-host -p codefree-o-acp` 和 `pnpm exec vitest run packages/provider-acp/src`。涉及宿主传输或打包时，执行 `pnpm test:acp-host`。涉及 Rust 桥接时，执行 `pnpm --dir desktop check:rust`。
