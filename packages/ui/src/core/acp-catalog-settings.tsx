import { SettingsActions } from "./settings-group.js";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invalidateAcpPreviews } from "./acp-preview-cache.js";
import { v4 as uuid } from "uuid";
import {
  ACP_AGENT_INSTALL_FAILED,
  ACP_NODE_NOT_FOUND,
  ACP_NPM_NOT_FOUND,
  CURATED_ACP_ENGINES,
  type AcpAgentCatalogPage,
  type AcpAgentRegistration,
  type AgentEngine,
} from "@codexly/protocol";
import { Button } from "./button.js";
import { Input } from "./input.js";
import { AgentEngineIcon } from "./agent-engine-icon.js";
import { SettingsSaveStatus } from "./settings-save-status.js";
import {
  AcpStage,
  useAcpCatalogProgress,
  type AcpCatalogProgressReader,
} from "./acp-catalog-progress.js";

type CatalogMutation = (
  engine: AgentEngine,
  options?: { idempotencyKey?: string },
) => Promise<AcpAgentCatalogPage>;
export interface AcpCatalogClient extends AcpCatalogProgressReader {
  getAcpAgentCatalog(options?: {
    signal?: AbortSignal;
    refresh?: boolean;
    cached?: boolean;
    checkUpdates?: boolean;
  }): Promise<AcpAgentCatalogPage>;
  installAcpAgent: CatalogMutation;
  updateAcpAgent: CatalogMutation;
  removeAcpAgent: CatalogMutation;
  configureAcpAgent(
    input: AcpAgentRegistration,
    options?: { idempotencyKey?: string },
  ): Promise<AcpAgentCatalogPage>;
}
const key = ["acp-agent-catalog"] as const;
const nativeInstallErrorPrefix = `${ACP_AGENT_INSTALL_FAILED}:`;

export function acpCatalogErrorMessage(error: unknown, zh: boolean, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  if (error.name === "TimeoutError" || error.message === "ACP host request timed out")
    return zh ? "等待 ACP 宿主响应超时。" : "The ACP host did not respond in time.";
  if (error instanceof TypeError || error.message === "ACP host disconnected")
    return zh ? "与 ACP 宿主的连接中断。" : "The connection to the ACP host was lost.";
  if (error.name === "CodexlyResponseError")
    return zh ? "ACP 宿主返回了无效响应。" : "The ACP host returned an invalid response.";
  const code = "code" in error ? error.code : undefined;
  // IPC 复用字符串错误帧，只展示安装器明确标记的诊断。
  const detail =
    code === ACP_AGENT_INSTALL_FAILED
      ? error.message
      : code === "ACP_REQUEST_FAILED" && error.message.startsWith(nativeInstallErrorPrefix)
        ? error.message.slice(nativeInstallErrorPrefix.length)
        : "";
  if (detail) return acpCatalogDiagnosticMessage(detail, zh);
  if ("status" in error && typeof error.status === "number")
    return `${fallback}（HTTP ${String(error.status)}）`;
  return fallback;
}

export function acpCatalogDiagnosticMessage(detail: string, zh: boolean): string {
  const fileError = /（(EPERM|EACCES|EBUSY)）(?:；|$)/u.exec(detail)?.[1];
  if (fileError === "EBUSY")
    return zh
      ? `${detail}。请关闭运行 CodeAgent 的设备上可能占用这些文件的程序，然后重试。`
      : "Another process is using files needed by the Agent (EBUSY). Close programs that may be using those files on the computer running CodeAgent, then retry.";
  if (fileError)
    return zh
      ? `${detail}。请在运行 CodeAgent 的设备上关闭可能占用安装文件的程序，检查安全软件的拦截记录，并确认运行 CodeAgent 的账号有权写入 Agent 安装目录，然后重试。`
      : `The system blocked access to files needed by the Agent (${fileError}). Close programs that may be using those files, review your security software's block history, and check that the account running CodeAgent can write to the Agent install folder. Then retry.`;
  switch (detail) {
    case ACP_NODE_NOT_FOUND:
      return zh
        ? "未找到 Node.js。请在运行 CodeAgent 的电脑上安装 Node.js（含 npm），重启 CodeAgent 后重试。"
        : "Node.js was not found. Install Node.js (with npm) on the computer running CodeAgent, then restart CodeAgent and try again.";
    case ACP_NPM_NOT_FOUND:
      return zh
        ? "已找到 Node.js，但未找到 npm。请安装 npm，重启 CodeAgent 后重试。"
        : "Node.js was found, but npm is missing. Install npm, then restart CodeAgent and try again.";
    default:
      return detail;
  }
}

/** 添加弹窗独立于原有配置面板；安装成功后只更新目录并选择新增 Agent。 */
export function AcpAgentPicker({
  client,
  language,
  onAdded,
  onPendingChange,
  inline = false,
}: Readonly<{
  client: Partial<AcpCatalogClient>;
  language: "zh-CN" | "en";
  onAdded: (engine: AgentEngine) => void;
  onPendingChange: (pending: boolean) => void;
  inline?: boolean;
}>) {
  const zh = language === "zh-CN";
  const cache = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      client.getAcpAgentCatalog?.({ signal }) ?? Promise.reject(new Error("ACP unavailable")),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState<AgentEngine>();
  const progress = useAcpCatalogProgress(client, installing !== undefined);
  const [error, setError] = useState<string>();
  const pending = useRef<Promise<boolean> | undefined>(undefined);
  const retry = useRef<(() => void) | undefined>(undefined);
  const AgentName = inline ? "p" : "h3";
  // 引导和空设置直接展示同一份精选目录，搜索仅在设置弹窗中提供。
  const entries = CURATED_ACP_ENGINES.flatMap((engine) => {
    const agent = query.data?.agents.find((entry) => entry.engine === engine);
    return agent && !agent.installed && agent.name.toLowerCase().includes(filter.toLowerCase())
      ? [agent]
      : [];
  });
  const run = (engine: AgentEngine, action: () => Promise<AcpAgentCatalogPage>) => {
    if (pending.current) return;
    retry.current = () => {
      run(engine, action);
    };
    setBusy(true);
    setInstalling(engine);
    onPendingChange(true);
    setError(undefined);
    // 不取消工作区的后台发现；发现完成后仍需同步其他自动安装的 Agent。
    pending.current = Promise.resolve()
      .then(action)
      .then(async (page) => {
        await invalidateAcpPreviews(cache, engine);
        cache.setQueryData(key, page);
        onAdded(engine);
        return true;
      })
      .catch((cause: unknown) => {
        setError(
          acpCatalogErrorMessage(
            cause,
            zh,
            zh ? "ACP 宿主未能完成安装。" : "The ACP host could not complete the installation.",
          ),
        );
        return false;
      })
      .finally(() => {
        setBusy(false);
        setInstalling(undefined);
        onPendingChange(false);
        pending.current = undefined;
      });
  };
  return (
    <section className="flex min-h-0 flex-col gap-4">
      <SettingsSaveStatus
        status={error && !inline ? "error" : "idle"}
        labels={{
          saving: zh ? "正在保存…" : "Saving…",
          saved: zh ? "已保存" : "Saved",
          saveError: error ?? "",
          retry: zh ? "重试" : "Retry",
        }}
        onRetry={() => {
          retry.current?.();
        }}
        beforeLeave={() => pending.current ?? Promise.resolve(true)}
      />
      {query.isError ? (
        <SettingsActions>
          <p role="alert" className="min-w-0 wrap-anywhere text-body-small text-danger">
            {acpCatalogErrorMessage(
              query.error,
              zh,
              zh ? "无法读取助手目录。" : "Could not load the assistant catalog.",
            )}
          </p>
          <Button
            variant="ghost"
            onClick={() => {
              void query.refetch();
            }}
          >
            {zh ? "重试" : "Retry"}
          </Button>
        </SettingsActions>
      ) : null}
      {!query.data && !query.isError ? (
        <p role="status" className="px-3 py-2 text-body-small text-muted-foreground">
          {zh ? "正在加载助手…" : "Loading assistants…"}
        </p>
      ) : null}
      {query.data && entries.length === 0 ? (
        <p className="px-3 py-2 text-body-small text-muted-foreground">
          {filter
            ? zh
              ? "没有匹配的助手"
              : "No matching assistants"
            : zh
              ? "没有可安装的助手"
              : "No assistants available to install"}
        </p>
      ) : null}
      {/* 搜索框留在滚动区外，四周完整显示键盘焦点描边。 */}
      {inline ? null : (
        <Input
          type="search"
          variant="outline"
          className="shrink-0"
          aria-label={zh ? "搜索 Agent" : "Search agents"}
          placeholder={zh ? "搜索 Agent" : "Search agents"}
          disabled={busy}
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value);
          }}
        />
      )}
      {error && inline ? (
        <p role="alert" className="wrap-anywhere px-3 text-body-small text-danger">
          {error}
        </p>
      ) : null}
      {entries.length ? (
        <ul
          aria-label={zh ? "可安装的助手" : "Assistants available to install"}
          className={
            inline
              ? "divide-y divide-separator rounded-xl border border-separator-strong bg-panel shadow-control"
              : "min-h-0 space-y-4 overflow-y-auto"
          }
        >
          {entries.map((agent) => (
            <li
              key={agent.engine}
              className={
                inline
                  ? "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-3 py-2.5 sm:px-4"
                  : "flex flex-wrap items-center gap-3 rounded-control border border-separator p-3"
              }
            >
              <AgentName className="mr-auto flex min-w-0 items-center gap-3 text-body-small font-medium">
                <span
                  aria-hidden="true"
                  className={
                    inline
                      ? "grid size-9 shrink-0 place-items-center rounded-lg bg-control [&>svg]:size-5"
                      : "inline-flex shrink-0"
                  }
                >
                  <AgentEngineIcon engine={agent.engine} />
                </span>
                <span className="min-w-0 wrap-anywhere">{agent.name}</span>
              </AgentName>
              {inline ? null : (
                <span className="text-label text-muted-foreground">{agent.version}</span>
              )}
              <Button
                type="button"
                variant={inline ? "outline" : "default"}
                className={inline ? "min-h-10 min-w-18 sm:min-h-8" : undefined}
                aria-label={
                  inline && installing !== agent.engine
                    ? `${zh ? "安装" : "Install"} ${agent.name}`
                    : undefined
                }
                disabled={busy}
                onClick={() => {
                  run(
                    agent.engine,
                    () =>
                      client.installAcpAgent?.(agent.engine, { idempotencyKey: uuid() }) ??
                      Promise.reject(new Error("ACP unavailable")),
                  );
                }}
              >
                {installing === agent.engine
                  ? zh
                    ? "正在安装…"
                    : "Installing…"
                  : zh
                    ? "安装"
                    : "Install"}
              </Button>
              {installing === agent.engine ? (
                <div className={inline ? "col-span-2 pb-1" : "w-full"}>
                  <AcpStage
                    zh={zh}
                    progress={
                      progress?.operations.find((operation) => operation.engine === agent.engine)
                        ?.progress
                    }
                  />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
