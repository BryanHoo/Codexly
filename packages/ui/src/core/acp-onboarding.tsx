import { useId, useState } from "react";
import { ArrowRight, CircleAlert, LoaderCircle, RefreshCw } from "lucide-react";
import {
  isInstalledAcpAgent,
  type AcpAgentCatalogPage,
  type AgentEngine,
  type AcpAgentCatalogProgress,
} from "@codexly/protocol";
import { AcpStage } from "./acp-catalog-progress.js";
import { AcpAgentPicker, type AcpCatalogClient } from "./acp-catalog-settings.js";
import { AgentEngineIcon } from "./agent-engine-icon.js";
import { Button } from "./button.js";
import { Progress } from "./progress.js";

const messages = {
  scanning: ["正在查找 AI 助手", "Checking for AI assistants"],
  failed: ["无法检测助手", "Couldn’t check for assistants"],
  connect: ["连接 AI 助手", "Connect an AI assistant"],
  install: ["添加 AI 助手", "Add an AI assistant"],
} as const;

/** 扫描、安装和连接都使用宿主目录。跳过引导后，已发出的检测继续运行。 */
export function AcpOnboarding({
  zh,
  pending,
  error,
  agents,
  progress,
  client,
  onRetry,
  onContinue,
  onConfigure,
}: Readonly<{
  zh: boolean;
  pending: boolean;
  error: string | undefined;
  agents: AcpAgentCatalogPage["agents"];
  progress: AcpAgentCatalogProgress | undefined;
  client: Partial<AcpCatalogClient>;
  onRetry: () => void;
  onContinue: () => void;
  onConfigure: (engine: AgentEngine) => void;
}>) {
  const titleId = useId();
  const [installing, setInstalling] = useState(false);
  const installed = agents.filter(isInstalledAcpAgent);
  const scan = progress?.discovery;
  const operation = progress?.operations.find(({ action }) => action === "automatic");
  const phase = pending ? "scanning" : error ? "failed" : installed.length ? "connect" : "install";
  const title = messages[phase][zh ? 0 : 1];
  // 检测中的自动下载由宿主继续，按钮只切换到工作区。
  const continueLabel = pending
    ? zh
      ? "在后台继续"
      : "Continue in background"
    : zh
      ? "稍后设置"
      : "Set up later";
  const description =
    phase === "install" || phase === "connect"
      ? installed.length && installed.every((agent) => !agent.setupPending)
        ? zh
          ? "助手已停用。打开设置即可重新启用。"
          : "Your assistants are disabled. Open settings to turn one back on."
        : zh
          ? "选择助手后会自动读取本机登录信息或 API 配置。确认连接后，助手将自动启用。"
          : "Choose an assistant to check for a local account or API configuration. It turns on once connected."
      : undefined;

  return (
    <main
      aria-labelledby={titleId}
      className="fixed inset-0 z-40 overflow-y-auto overscroll-contain bg-window text-foreground"
    >
      <div className="mx-auto grid min-h-full w-full max-w-5xl content-center items-center gap-x-16 gap-y-7 px-6 py-10 sm:px-12 sm:py-14 md:grid-cols-[minmax(0,1fr)_minmax(0,1.14fr)] md:gap-y-5">
        <header className="space-y-4 md:space-y-6">
          <div className="flex items-center gap-2.5">
            <img alt="" src="/brand/codexly-mark.svg" width="30" height="30" className="size-7.5" />
            <span className="text-base font-semibold tracking-tight">Codexly</span>
          </div>
          <div aria-live="polite" className="space-y-2.5">
            <h1
              id={titleId}
              className="text-[clamp(1.875rem,5vw,2.75rem)] leading-tight font-semibold tracking-tight"
            >
              {title}
            </h1>
            {description ? (
              <p className="max-w-sm text-body leading-relaxed text-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
        </header>
        <div className="min-w-0 md:col-start-2 md:row-span-2 md:row-start-1">
          {phase === "scanning" ? (
            <div className="space-y-3.5 rounded-xl border border-separator-strong bg-panel p-4 shadow-control sm:p-5">
              {/* 进度来自运行 Codexly 的电脑，未知总量时只显示活动状态。 */}
              <div role="status" className="flex items-center gap-3 text-body-small">
                <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand">
                  <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
                </span>
                <span>{zh ? "正在检查本机安装" : "Scanning local installations"}</span>
                {scan ? (
                  <span className="ml-auto tabular-nums text-muted-foreground">
                    {scan.checked}/{scan.total}
                  </span>
                ) : null}
              </div>
              {scan && scan.total > 0 ? (
                <Progress
                  value={(100 * scan.checked) / scan.total}
                  aria-label={zh ? "检测进度" : "Scan progress"}
                />
              ) : null}
              {operation ? (
                <div className="space-y-2 border-t border-separator pt-3">
                  <p className="text-body-small font-medium">{operation.name}</p>
                  <AcpStage progress={operation.progress} zh={zh} />
                </div>
              ) : null}
            </div>
          ) : phase === "failed" ? (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-separator-strong bg-panel p-4 shadow-control sm:p-5">
              <p
                role="alert"
                className="flex min-w-0 items-center gap-2.5 text-body-small text-muted-foreground"
              >
                <CircleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
                <span className="min-w-0 wrap-anywhere">{error}</span>
              </p>
              <Button type="button" variant="outline" onClick={onRetry}>
                <RefreshCw aria-hidden="true" />
                {zh ? "重新检测" : "Scan again"}
              </Button>
            </div>
          ) : phase === "connect" ? (
            <div className="overflow-hidden rounded-xl border border-separator-strong bg-panel shadow-control">
              <ul
                aria-label={zh ? "已安装的助手" : "Installed assistants"}
                className="max-h-64 divide-y divide-separator overflow-y-auto"
              >
                {installed.map((agent) => (
                  <li
                    key={agent.engine}
                    className="flex items-center gap-3 px-4 py-2.5 text-body-small"
                  >
                    <span
                      aria-hidden="true"
                      className="grid size-9 shrink-0 place-items-center rounded-lg bg-control [&>svg]:size-5"
                    >
                      <AgentEngineIcon engine={agent.engine} />
                    </span>
                    <span className="min-w-0 flex-1 wrap-anywhere font-medium">{agent.name}</span>
                    <Button
                      type="button"
                      variant={agent.setupPending ? "default" : "outline"}
                      size="touch"
                      aria-label={
                        agent.setupPending
                          ? zh
                            ? `配置 ${agent.name}`
                            : `Set up ${agent.name}`
                          : zh
                            ? `打开 ${agent.name} 设置`
                            : `Open ${agent.name} settings`
                      }
                      onClick={() => {
                        onConfigure(agent.engine);
                      }}
                    >
                      {agent.setupPending ? (zh ? "配置" : "Set up") : zh ? "打开设置" : "Settings"}
                      <ArrowRight aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <AcpAgentPicker
              client={client}
              language={zh ? "zh-CN" : "en"}
              inline
              onAdded={onConfigure}
              onPendingChange={setInstalling}
            />
          )}
        </div>
        <div className="flex items-start md:col-start-1">
          <Button
            type="button"
            variant="ghost"
            className="-ml-3 min-h-10"
            disabled={installing}
            onClick={onContinue}
          >
            {continueLabel}
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </main>
  );
}
