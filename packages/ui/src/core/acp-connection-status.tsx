import type { AcpAgentProfile } from "@codexly/protocol";
import { TooltipLabel } from "./tooltip.js";

export function AcpConnectionStatus({
  profile,
  connected,
  editing,
  cached,
  chinese,
}: Readonly<{
  profile: AcpAgentProfile | undefined;
  connected: boolean;
  editing: boolean;
  cached: boolean;
  chinese: boolean;
}>) {
  const identity = profile?.authStatus;
  const copy = chinese
    ? {
        connected: cached ? "已配置" : "已连接",
        editing: "待保存",
        missingKey: "缺少 API Key",
        signedOut: "未登录",
        customApi: "自定义 API",
        unknown: "状态未知",
        failed: "检测失败",
      }
    : {
        connected: cached ? "Configured" : "Connected",
        editing: "Unsaved changes",
        missingKey: "API key required",
        signedOut: "Not signed in",
        customApi: "Custom API",
        unknown: "Status unknown",
        failed: "Check failed",
      };
  let label = copy.unknown;
  if (!profile) label = copy.failed;
  else if (editing) label = copy.editing;
  else if (connected) label = copy.connected;
  else if (profile.engine === "codex" && profile.connection?.hasCredentials === false)
    label = copy.missingKey;
  else if (identity?.kind === "none") label = copy.signedOut;
  // 标题以纯文字展示连接结论，已连接使用主题色；账号和 API 路由保留为补充提示。
  const details = [
    identity?.kind === "account" ? identity.label : undefined,
    identity?.kind === "account" ? identity.account?.email : undefined,
    profile?.connection || identity?.kind === "gateway" ? copy.customApi : undefined,
    identity?.kind === "api_key" ? "API Key" : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <TooltipLabel tip={details || undefined}>
      <span
        role="status"
        aria-label={chinese ? "连接状态" : "Connection status"}
        data-connected={connected ? "true" : "false"}
        className={`settings-badge settings-status-badge shrink-0 whitespace-nowrap font-medium ${
          connected ? "text-brand" : "text-muted-foreground"
        }`}
      >
        <span aria-hidden="true" className="settings-status-dot" />
        {label}
      </span>
    </TooltipLabel>
  );
}
