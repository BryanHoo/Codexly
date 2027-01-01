import { QueryClientContext, queryOptions, skipToken, useQuery } from "@tanstack/react-query";
import { ArrowRight, PanelLeft, Plug, Plus } from "lucide-react";
import { useCallback, useContext, useId, useSyncExternalStore } from "react";
import {
  hasAcpAgentConnection,
  type AcpAgentCatalogPage,
  type AcpAgentProfile,
  type AcpSettingsSnapshot,
} from "@codexly/protocol";
import { acpSettingsSnapshotKey } from "./acp-preview-cache.js";
import { AcpComposerSettingsContext, AcpSetupSettingsContext } from "./acp-composer-settings.js";
import { Button } from "./button.js";
import { useSelectedEngines } from "./engine-selection.js";

/** 中栏观察本地快照或主动连接的结果，不为判断引导状态另起一次 Agent 握手。 */
export function useWorkbenchNeedsAgentSetup(acp: boolean) {
  const engines = useSelectedEngines();
  const cache = useContext(QueryClientContext);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!acp || !engines?.length || !cache) return () => undefined;
      return cache.getQueryCache().subscribe(({ query }) => {
        const [scope] = query.queryKey as readonly unknown[];
        if (scope === "acp-agent-profile" || scope === "acp-settings-snapshot") notify();
      });
    },
    [acp, cache, engines],
  );
  const needsSetup = useCallback(
    () =>
      acp &&
      engines?.every((engine) => {
        const profile =
          cache?.getQueryData<AcpAgentProfile>(["acp-agent-profile", engine]) ??
          cache?.getQueryData<AcpSettingsSnapshot>(acpSettingsSnapshotKey(engine))?.profile;
        // 缓存缺失不能证明已登出，保留已有用户访问工作区的能力。
        return profile && !hasAcpAgentConnection(profile);
      }) === true,
    [acp, cache, engines],
  );
  return useSyncExternalStore(subscribe, needsSetup, needsSetup);
}

/** 占用中栏主体，设置按钮与聊天模型选择器共用导航。 */
export function WorkbenchAgentSetup({
  language,
  sidebarLabel,
  onOpenSidebar,
}: Readonly<{
  language: string;
  sidebarLabel: string;
  onOpenSidebar: (() => void) | undefined;
}>) {
  const { data: catalogState } = useQuery({
    ...queryOptions<AcpAgentCatalogPage>({
      queryKey: ["acp-agent-catalog"],
      queryFn: skipToken,
    }),
    select: (catalog) => {
      const installed = catalog.agents.filter((agent) => agent.installed);
      if (!installed.length) return "empty";
      return installed.some((agent) => agent.enabled || agent.setupPending)
        ? "connect"
        : "disabled";
    },
  });
  const installed = catalogState === "connect" || catalogState === "disabled";
  const openSettings = useContext(AcpComposerSettingsContext);
  const titleId = useId();
  const zh = language.startsWith("zh");
  const opening = useContext(AcpSetupSettingsContext);
  if (opening) {
    return (
      <main className="grid min-h-0 place-items-center text-body-small text-muted-foreground">
        <p role="status">{zh ? "正在打开助手设置…" : "Opening assistant settings…"}</p>
      </main>
    );
  }
  const Icon = installed ? Plug : Plus;
  const title = installed
    ? zh
      ? "连接 AI 助手"
      : "Connect an AI assistant"
    : zh
      ? "添加 AI 助手"
      : "Add an AI assistant";
  const description =
    catalogState === "disabled"
      ? zh
        ? "助手已停用。打开设置即可重新启用。"
        : "Your assistants are disabled. Open settings to turn one back on."
      : installed
        ? zh
          ? "选择助手，使用本机登录信息、登录账号或配置自定义 API。"
          : "Select an assistant to use a local account, sign in, or connect a custom API."
        : zh
          ? "安装一个助手，即可设置连接并开始聊天。"
          : "Install an assistant to set up a connection and start chatting.";
  return (
    <main
      aria-labelledby={titleId}
      className="relative grid min-h-0 min-w-0 place-items-center overflow-y-auto bg-content px-5 py-12"
    >
      {onOpenSidebar ? (
        <Button
          aria-label={sidebarLabel}
          className="absolute top-2.5 left-2.5"
          id="workbench-sidebar-toggle"
          size="icon"
          type="button"
          variant="ghost"
          onClick={onOpenSidebar}
        >
          <PanelLeft aria-hidden="true" />
        </Button>
      ) : null}
      <div className="flex max-w-xs flex-col items-center gap-4 text-center">
        <span className="grid size-11 place-items-center rounded-xl border border-separator bg-control text-muted-foreground">
          <Icon aria-hidden="true" className="size-5" />
        </span>
        <div className="space-y-2">
          <h1 id={titleId} className="text-xl font-semibold tracking-tight">
            {title}
          </h1>
          <p className="text-body-small leading-relaxed text-muted-foreground">{description}</p>
        </div>
        <Button type="button" size="lg" onClick={openSettings} disabled={!openSettings}>
          {installed
            ? zh
              ? "打开助手设置"
              : "Open assistant settings"
            : zh
              ? "添加助手"
              : "Add assistant"}
          <ArrowRight aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
    </main>
  );
}
