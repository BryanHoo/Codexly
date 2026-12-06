# 使用诊断日志排查问题

## 导出 ZIP

1. 记录故障发生时间、所选 Agent、执行的操作和实际结果。
2. 在「设置 → 关于」导出诊断 ZIP。宿主或 Agent 启动失败时也可使用。
3. 查看 `manifest.json` 中的应用版本、系统、架构和运行时。使用 `logs/` 下的日志和 `metrics/runtime.json` 的运行指标定位故障。

## Web 和移动端

在电脑或手机浏览器的「设置 → 关于」导出诊断 ZIP。`application.json` 汇集近期浏览器异常、应用版本和服务端快照。下载链接绑定发起导出的配对会话，有效期为 5 分钟，并可领取一次。

若 Web 服务已退出或浏览器无法连接，请在运行服务的电脑上检查日志。手动运行 `codexly start` 时，日志位于 `~/.codexly/logs/web-<实际监听端口>.log`，文件达到 1 MiB 时轮转，上一份保存在同名的 `.log.1` 文件中。端口以启动时的终端输出为准。通过登录自启动运行时，使用 `codexly autostart logs` 查看近期后台日志。

## 定位问题

- 启动失败时，按时间查看 `warn` 和 `error`，检查程序退出或握手失败的记录。Agent 的安装或认证状态见「设置 → ACP」。
- 聊天失败时，结合故障时间、项目和任务标识查找 ACP 进程退出、回合失败或连接断开的记录。Web 和移动端可同时核对主机日志与浏览器导出的快照。
- 如果桌面聊天长时间停在「生成中」，在日志中查找 `acp_host_stderr_tail` 下的 `stdout_drain_timeout` 和 `acp_host_turn_interrupted`。若宿主已记录失败但界面仍在等待，也可查找 `runtime_event_consume_failed`。
- 分享前检查归档中的账户标识、文件路径和错误消息。安全问题使用仓库的私密报告渠道。[安全报告](../../SECURITY.md)
