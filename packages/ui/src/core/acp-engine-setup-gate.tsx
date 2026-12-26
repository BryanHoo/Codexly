import { toast } from "./notifications.js";
import { useQuery } from "@tanstack/react-query";
import {
  acpCatalogDiagnosticMessage,
  acpCatalogErrorMessage,
  type AcpCatalogClient,
} from "./acp-catalog-settings.js";
import { useAcpCatalogProgress } from "./acp-catalog-progress.js";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  TEMPORARY_TASK_SCOPE_ID,
  type AcpConfigPreview,
  type AcpDefaults,
  type AgentEngine,
} from "@codexly/protocol";
import {
  AcpStartupCacheContext,
  retryMissingAcpPreview,
  warmAcpPreviews,
} from "./acp-preview-cache.js";
import type { AcpDraftClient } from "./use-acp-draft.js";
import { ENGINE_SETUP_KEY, readEngineSetup } from "@codexly/frontend-core/engine-setup";
import { createAcpEngineSetupStorage } from "@codexly/frontend-core/acp-engine-setup";
import type { AcpAuthClient } from "./acp-auth-settings.js";
import { EngineSetupGate } from "./engine-setup-gate.js";
import { EngineSelectionProvider } from "./engine-selection-provider.js";
import { browserSetupStorage, useSelectedEngines, type SetupStorage } from "./engine-selection.js";
import { Button } from "./button.js";
import { AcpOnboarding } from "./acp-onboarding.js";
import { AcpSetupSettingsContext } from "./acp-composer-settings.js";
import { ProductStartup } from "./product-brand.js";

const discoveryToastId = "acp-discovery";

const AuthSettings = lazy(() =>
  import("./acp-auth-settings.js").then((module) => ({ default: module.AcpAuthSettings })),
);
const codefreeHistoryImportKey = ["acp-history-import", "acp-codefree-o"] as const;
export interface AcpEngineSetupClient extends AcpAuthClient {
  importAcpHistory?: (engine: AgentEngine, options: { signal: AbortSignal }) => Promise<void>;
  getAcpDefaults: (engine: AgentEngine) => Promise<AcpDefaults>;
  previewAcpConfig?: AcpDraftClient["previewAcpConfig"];
  getAcpConfigCache?: (
    engine: AgentEngine,
    options: { signal: AbortSignal },
  ) => Promise<AcpConfigPreview | null>;
  refreshAcpConfigCache?: (
    engine: AgentEngine,
    options: { signal: AbortSignal },
  ) => Promise<AcpConfigPreview | null>;
}

function AcpStartupPreview({
  client,
  children,
}: Readonly<{ client: AcpEngineSetupClient; children: ReactNode }>) {
  const cache = useQueryClient();
  const engines = useSelectedEngines();
  const codefreeEnabled = engines?.includes("acp-codefree-o") ?? false;
  useEffect(() => {
    if (!codefreeEnabled) {
      // 关闭时清除本次导入状态并取消进行中的查询，重新启用会再次扫描原生历史。
      cache.removeQueries({ queryKey: codefreeHistoryImportKey, exact: true });
      return;
    }
    const importHistory = client.importAcpHistory?.bind(client);
    if (!importHistory) return;
    const controller = new AbortController();
    // 历史同步独立于模型预热，旧任务可以在设置快照已缓存时照常进入侧栏。
    void cache
      .fetchQuery({
        queryKey: codefreeHistoryImportKey,
        staleTime: Infinity,
        queryFn: async ({ signal }) => {
          await importHistory("acp-codefree-o", { signal });
          signal.throwIfAborted();
          await cache.invalidateQueries({
            predicate: ({ queryKey }) =>
              queryKey[0] === "projects" &&
              (queryKey[2] === "tasks" || queryKey[2] === "task-catalog"),
          });
          return true;
        },
      })
      .catch(() => undefined)
      // 历史导入和模型探测共用宿主的身份锁。两者结束后只补读缺失的目录，避免后台轮询。
      .then(() => retryMissingAcpPreview(cache, "acp-codefree-o", controller.signal));
    return () => {
      controller.abort();
    };
  }, [cache, client, codefreeEnabled]);
  useEffect(() => {
    if (!engines) return;
    if (client.getAcpConfigCache && client.refreshAcpConfigCache) {
      const read = client.getAcpConfigCache.bind(client);
      const refresh = client.refreshAcpConfigCache.bind(client);
      void warmAcpPreviews(
        cache,
        engines,
        (engine, signal) => refresh(engine, { signal }),
        undefined,
        (engine, signal) => read(engine, { signal }),
      );
      return;
    }
    const preview = client.previewAcpConfig;
    if (!preview) return;
    // 使用普通聊天的宿主作用域预取，项目切换和分屏共用此应用级菜单快照。
    void warmAcpPreviews(cache, engines, (engine, signal) =>
      preview.call(
        client,
        TEMPORARY_TASK_SCOPE_ID,
        engine,
        { values: {}, includeCommands: true },
        { signal },
      ),
    );
  }, [cache, client, engines]);
  return (
    <AcpStartupCacheContext value={client.previewAcpConfig !== undefined}>
      {children}
    </AcpStartupCacheContext>
  );
}

function LegacyAcpEngineSetupGate({
  children,
  client,
  language,
  claudeSupported = true,
  storage = browserSetupStorage,
}: Readonly<{
  children: ReactNode;
  client: AcpEngineSetupClient;
  language: string;
  claudeSupported?: boolean;
  storage?: SetupStorage;
}>) {
  const cache = useQueryClient();
  const privateStorage = useMemo(() => createAcpEngineSetupStorage(storage), [storage]);
  const [saved] = useState(() => readEngineSetup(privateStorage.getItem(ENGINE_SETUP_KEY)));
  const engines = saved?.engines.filter((engine) => engine === "codex" || claudeSupported);
  // 已完成的用户直接进入工作区，不重新启动智能体、认证或设置会话。
  if (saved?.complete && engines?.length)
    return (
      <EngineSelectionProvider engines={engines} storage={privateStorage}>
        <AcpStartupPreview client={client}>{children}</AcpStartupPreview>
      </EngineSelectionProvider>
    );
  return (
    <EngineSetupGate
      language={language}
      storage={privateStorage}
      claudeSupported={claudeSupported}
      discover={() => Promise.resolve([])}
      prepare={async (engine) => {
        const profile = await client.getAcpAgent(engine);
        if (profile.engine !== engine) throw new Error("ACP engine mismatch");
        cache.setQueryData(["acp-agent-profile", engine], profile);
      }}
      check={async (engine) => {
        // 握手或认证回执不足以证明可用；用户确认后才创建、校验并关闭设置会话。
        const defaults = await client.getAcpDefaults(engine);
        cache.setQueryData(["acp-defaults", engine], defaults);
        return true;
      }}
      renderConfiguration={(engine, actions) => (
        <Suspense
          fallback={
            <p role="status">{language.startsWith("zh") ? "正在读取配置…" : "Loading settings…"}</p>
          }
        >
          <AuthSettings
            key={engine}
            client={client}
            engine={engine}
            language={language.startsWith("zh") ? "zh-CN" : "en"}
          />
          <Button className="mt-5 w-full" onClick={actions.onConnected}>
            {actions.continueLabel}
          </Button>
        </Suspense>
      )}
    >
      <AcpStartupPreview client={client}>{children}</AcpStartupPreview>
    </EngineSetupGate>
  );
}

type AcpEngineSetupProps = Parameters<typeof LegacyAcpEngineSetupGate>[0] & {
  client: Partial<AcpCatalogClient>;
  startupFallback?: ReactNode;
};

/** 首次进入等待可用目录，之后用同一份目录缓存即时同步设置和工作区。 */
function CatalogSetup({
  children,
  client,
  language,
  storage = browserSetupStorage,
  startupFallback,
}: AcpEngineSetupProps) {
  const privateStorage = useMemo(() => createAcpEngineSetupStorage(storage), [storage]);
  const [previouslyCompleted] = useState(
    () => readEngineSetup(privateStorage.getItem(ENGINE_SETUP_KEY))?.complete === true,
  );
  const [entered, setEntered] = useState(false);
  const refreshing = useRef(false);
  const openSettings = useRef(false);
  const takeSettingsRequest = useCallback(() => {
    const requested = openSettings.current;
    openSettings.current = false;
    return requested;
  }, []);
  const savedCatalog = useQuery({
    queryKey: ["acp-agent-catalog-at-startup"],
    queryFn: ({ signal }) =>
      client.getAcpAgentCatalog?.({ signal, cached: true }) ??
      Promise.reject(new Error("ACP catalog unavailable")),
    enabled: client.getAcpConfigCache !== undefined,
    retry: false,
    staleTime: Infinity,
  });
  const query = useQuery({
    queryKey: ["acp-agent-catalog"],
    queryFn: ({ signal }) =>
      client.getAcpAgentCatalog?.({ signal, refresh: refreshing.current }) ??
      Promise.reject(new Error("ACP catalog unavailable")),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const catalog = query.data ?? savedCatalog.data;
  const engines = useMemo(
    () =>
      catalog?.agents
        .filter((agent) => agent.installed && agent.enabled)
        .map((agent) => agent.engine) ?? [],
    [catalog],
  );
  // 本次目录确认无可用助手时显示引导。历史完成记录仅在目录完全不可读时用于离线恢复。
  const workspaceAvailable =
    engines.length > 0 || (previouslyCompleted && query.isError && catalog === undefined);
  const waiting = !entered && !workspaceAvailable;
  // 宿主快照确认没有可用 Agent，且本端从未完成配置时，才提前展现首次扫描引导。
  // 已完成过配置或缺少快照时，等待本次目录确认。用户主动重试时继续显示扫描进度。
  const needsCatalogResult =
    (query.isPending && !query.isFetched && (previouslyCompleted || !savedCatalog.isSuccess)) ||
    (query.isError && savedCatalog.isLoading);
  const progress = useAcpCatalogProgress(
    client,
    waiting && !needsCatalogResult && query.isFetching,
  );
  const zh = language.startsWith("zh");
  const catalogError = query.isError
    ? acpCatalogErrorMessage(
        query.error,
        zh,
        zh ? "未能读取本机助手列表。" : "Couldn’t load the local assistant list.",
      )
    : undefined;
  const retry = useCallback(() => {
    refreshing.current = true;
    void query.refetch({ cancelRefetch: false }).finally(() => {
      refreshing.current = false;
    });
  }, [query.refetch]);
  useEffect(() => {
    if (workspaceAvailable) setEntered(true);
    if (engines.length) {
      // 仅保存宿主确认已启用的目录。“稍后设置”只对当前启动有效。
      privateStorage.setItem(ENGINE_SETUP_KEY, JSON.stringify({ engines, complete: true }));
    }
  }, [engines, privateStorage, workspaceAvailable]);
  useEffect(() => {
    if (waiting || query.isFetching) return;
    if (query.isError || query.data?.agents.some((agent) => agent.error)) {
      toast.warning(zh ? "部分 Agent 准备失败" : "Some agents could not be prepared", {
        id: discoveryToastId,
        duration: 0,
        description:
          catalogError ??
          query.data?.agents
            .flatMap((agent) =>
              agent.error
                ? [`${agent.name} — ${acpCatalogDiagnosticMessage(agent.error, zh)}`]
                : [],
            )
            .join("\n") ??
          "",
        action: { label: zh ? "重新检测" : "Scan again", onClick: retry },
      });
      return () => {
        toast.dismiss(discoveryToastId);
      };
    }
  }, [waiting, query.isFetching, query.isError, query.data, catalogError, retry, zh]);
  if (waiting && needsCatalogResult) {
    return startupFallback ?? <ProductStartup language={language} />;
  }
  if (waiting)
    return (
      <AcpOnboarding
        zh={zh}
        pending={query.isPending || query.isFetching}
        error={catalogError}
        agents={catalog?.agents ?? []}
        progress={progress}
        client={client}
        onRetry={retry}
        onContinue={() => {
          setEntered(true);
        }}
        onConfigure={() => {
          openSettings.current = true;
          setEntered(true);
        }}
      />
    );
  return (
    <EngineSelectionProvider engines={engines} synchronize storage={privateStorage}>
      <AcpSetupSettingsContext value={takeSettingsRequest}>
        <AcpStartupPreview client={client}>{children}</AcpStartupPreview>
      </AcpSetupSettingsContext>
    </EngineSelectionProvider>
  );
}
export function AcpEngineSetupGate(props: AcpEngineSetupProps) {
  return props.client.getAcpAgentCatalog ? (
    <CatalogSetup {...props} />
  ) : (
    <LegacyAcpEngineSetupGate {...props} />
  );
}
