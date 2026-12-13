import { errorGuidance } from "@codexly/frontend-core/action-feedback";
import { TooltipLabel } from "./tooltip.js";
import { Plus } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./dialog.js";
import { toast } from "./notifications.js";
import { AcpAgentPicker, type AcpCatalogClient } from "./acp-catalog-settings.js";
import { canApply, useAcpAgentUpdates } from "./acp-agent-updates.js";
import { useAcpAgentUpdateRequest } from "./acp-composer-settings.js";
import { AcpAgentMaintenance } from "./acp-agent-maintenance.js";
import {
  acpSettingsRefreshKey,
  acpSettingsSnapshotKey,
  invalidateAcpPreviews,
} from "./acp-preview-cache.js";
import { SettingsGroup } from "./settings-group.js";
import {
  useState,
  useRef,
  useContext,
  useEffect,
  useEffectEvent,
  useSyncExternalStore,
} from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  hasAcpAgentConnection,
  type AcpAgentProfile,
  type AgentEngine,
  type AcpAgentCatalogPage,
} from "@codexly/protocol";
import { AgentEngineIcon } from "./agent-engine-icon.js";
import { AcpAuthSettings, type AcpAuthClient } from "./acp-auth-settings.js";
import {
  AcpDefaultSettings,
  acpDefaultSettingsLabels,
  type AcpDefaultsClient,
} from "./acp-default-settings.js";
import type { AcpConfigOptionsProps } from "./acp-config-options.js";
import { AcpEngineSettingsGate } from "./acp-engine-settings-gate.js";
import { EngineActivationContext, useSelectedEngines } from "./engine-selection.js";
import { useSettingsNavigation } from "./settings-save-status.js";
import { Button } from "./button.js";
import { Switch } from "./switch.js";

const legacyAgents = [
  { engine: "codex", name: "Codex" },
  { engine: "claude", name: "Claude Code" },
] as const;

/** 共享紧凑主从布局；仅挂载选中的 Agent，保留保存屏障和原生准备边界。 */
export function AcpSettingsPanel({
  client,
  language,
  Field,
  Select,
  openExternalUrl,
  initialEngine = "codex",
}: Readonly<{
  client: Partial<AcpAuthClient & AcpCatalogClient> & AcpDefaultsClient;
  language: "zh-CN" | "en";
  initialEngine?: AgentEngine;
  openExternalUrl?: (url: string) => void | Promise<void>;
}> &
  Pick<AcpConfigOptionsProps, "Field" | "Select">) {
  const update = useAcpAgentUpdateRequest();
  const request = update?.request;
  const [selection, setEngine] = useState(request?.engine ?? initialEngine);
  // 停用时仅展示目录元数据，安装或主动启用需要登录时才挂载认证表单。
  const [adding, setAdding] = useState(false);
  const [setup, setSetup] = useState<AgentEngine>();
  const startSetup = (engine: AgentEngine) => {
    setEngine(engine);
    setSetup(engine);
    setAdding(false);
  };
  const addButton = useRef<HTMLButtonElement>(null);
  const [installing, setInstalling] = useState(false);
  const [updating, setUpdating] = useState<AgentEngine>();
  const [maintaining, setMaintaining] = useState(false);
  const managed =
    !!client.getAcpAgentCatalog && !!client.installAcpAgent && !!client.configureAcpAgent;
  const catalog = useQuery({
    queryKey: ["acp-agent-catalog"],
    enabled: managed,
    queryFn: ({ signal }) =>
      client.getAcpAgentCatalog?.({ signal }) ?? Promise.reject(new Error("ACP unavailable")),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const agents: readonly { engine: AgentEngine; name: string; enabled?: boolean }[] = managed
    ? (catalog.data?.agents.filter((agent) => agent.installed) ?? [])
    : legacyAgents;
  const current = agents.find((agent) => agent.engine === selection) ?? agents[0];
  const engine = current?.engine;
  const selected = catalog.data?.agents.find((agent) => agent.engine === engine && agent.installed);
  // 版本和首次配置的连接状态共用表单缓存，停用时不主动握手。
  const { data: profile } = useQuery<AcpAgentProfile>({
    queryKey: ["acp-agent-profile", engine],
    queryFn: skipToken,
    enabled: false,
  });
  const updates = useAcpAgentUpdates(client, managed ? catalog.data : undefined);
  const version = selected?.installedVersion ?? profile?.agentInfo?.version;
  const updateVersion =
    selected?.enabled && selected.canUpdate && selected.installedVersion && client.updateAcpAgent
      ? updates.data?.agents.find(
          (agent) =>
            agent.engine === selected.engine &&
            agent.installedVersion === selected.installedVersion,
        )?.updateVersion
      : undefined;

  const navigate = useSettingsNavigation();
  const selectUpdate = useEffectEvent(() => {
    if (!request || !catalog.data) return;
    if (!canApply(catalog.data, request)) {
      update.consume(request);
      return;
    }
    if (selection === request.engine) return;
    navigate(() => {
      setEngine(request.engine);
    });
  });
  useEffect(() => {
    if (!maintaining && !installing && updating === undefined) selectUpdate();
  }, [request, catalog.data, maintaining, installing, updating]);
  const enabled = useSelectedEngines();
  const chinese = language === "zh-CN";
  const name = current?.name ?? "";
  const cache = useQueryClient();
  const activation = useContext(EngineActivationContext);
  const snapshot = useSyncExternalStore(
    activation?.subscribe ?? noSubscribe,
    activation?.getSnapshot ?? noSnapshot,
    activation?.getSnapshot ?? noSnapshot,
  );
  useEffect(() => {
    if (managed && catalog.data)
      activation?.synchronize(
        catalog.data.agents
          .filter((agent) => agent.installed && agent.enabled)
          .map((agent) => agent.engine),
      );
  }, [activation, managed, catalog.data]);
  const configureEnabled = async (target: AgentEngine, checked: boolean) => {
    const agent = catalog.data?.agents.find((agent) => agent.engine === target);
    if (!agent?.command || !client.configureAcpAgent) throw new Error("ACP unavailable");
    setUpdating(target);
    try {
      const page = await client.configureAcpAgent({
        engine: target,
        name: agent.name,
        command: agent.command,
        args: agent.args ?? [],
        enabled: checked,
      });
      setSetup(undefined);
      cache.setQueryData<AcpAgentCatalogPage>(["acp-agent-catalog"], page);
    } catch (error) {
      if (checked) startSetup(target);
      throw error;
    } finally {
      setUpdating(undefined);
    }
  };
  const inactive = managed && !selected?.enabled;
  const detail =
    inactive && setup !== engine ? (
      <p className="text-body-small text-muted-foreground">
        {chinese
          ? `${name} 已停用。打开开关后即可检查连接并配置。`
          : `${name} is disabled. Turn it on to check the connection and configure it.`}
      </p>
    ) : engine ? (
      <div className="space-y-7">
        <AcpAuthSettings
          key={engine}
          client={client}
          engine={engine}
          language={language}
          openExternalUrl={openExternalUrl}
          useSnapshots={!!client.getAcpAgentCatalog && !inactive}
          connectedContent={(defaults) =>
            !inactive && (
              <SettingsGroup title={chinese ? "会话默认配置" : "Session defaults"}>
                <AcpDefaultSettings
                  client={client}
                  engine={engine}
                  Field={Field}
                  Select={Select}
                  labels={acpDefaultSettingsLabels[language]}
                  language={language}
                  snapshotDefaults={defaults}
                />
              </SettingsGroup>
            )
          }
        />
      </div>
    ) : null;
  // 空目录占用整个内容区，用户可以直接安装。安装完成后同一目录会驱动已安装详情。
  if (managed && !engine)
    return (
      <section
        aria-label="ACP"
        className="h-full min-h-0 overflow-y-auto px-5 py-8 sm:px-10 sm:py-12"
      >
        <div className="mx-auto max-w-lg space-y-5">
          <header className="space-y-1.5">
            <h2 className="text-xl font-semibold tracking-tight">
              {chinese ? "添加 AI 助手" : "Add an AI assistant"}
            </h2>
            <p className="text-body-small text-muted-foreground">
              {chinese
                ? "安装后，登录账号或连接自定义 API。"
                : "After installation, sign in or connect a custom API."}
            </p>
          </header>
          <AcpAgentPicker
            client={client}
            language={language}
            inline
            onAdded={startSetup}
            onPendingChange={setInstalling}
          />
        </div>
      </section>
    );
  return (
    <section aria-label="ACP" className="h-full min-h-0 min-w-0">
      <div className="grid h-full min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] overflow-hidden lg:grid-rows-1 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <aside
          aria-label="Agent"
          className="flex min-h-0 min-w-0 flex-col overflow-hidden border-b border-separator bg-window p-3 lg:border-b-0 lg:border-r lg:py-4"
        >
          <div className="mb-3 flex shrink-0 items-center justify-between px-2.5">
            <h2 className="text-meta font-medium text-subtle-foreground">Agent</h2>
            <span className="settings-badge font-medium tabular-nums text-subtle-foreground">
              {agents.length}
            </span>
          </div>
          <nav
            aria-label={chinese ? "选择 Agent" : "Choose agent"}
            className="settings-nav-scroll flex min-h-0 gap-1 overflow-x-auto overscroll-contain lg:flex-1 lg:flex-col lg:overflow-y-auto"
          >
            {agents.map((agent) => {
              const connectionRequired =
                setup === agent.engine &&
                engine === setup &&
                !agent.enabled &&
                !hasAcpAgentConnection(profile);
              const lastLegacy =
                !managed &&
                (snapshot?.engines ?? enabled)?.length === 1 &&
                (snapshot?.engines ?? enabled)?.includes(agent.engine);
              const isSelected = engine === agent.engine;
              return (
                <div
                  key={agent.engine}
                  data-active={isSelected ? "true" : undefined}
                  className={`settings-agent-row group/agent min-w-48 shrink-0 rounded-control lg:min-w-0 ${isSelected ? "" : "hover:bg-control-hover"}`}
                >
                  <div className="flex items-center gap-1 pr-2">
                    <Button
                      type="button"
                      variant="ghost"
                      aria-current={isSelected ? "page" : undefined}
                      disabled={maintaining}
                      className={`h-10 min-w-0 flex-1 justify-start gap-2.5 px-3 bg-transparent hover:bg-transparent ${isSelected ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                      onClick={() => {
                        if (!isSelected)
                          navigate(() => {
                            setSetup(undefined);
                            setEngine(agent.engine);
                          });
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="flex size-6 shrink-0 items-center justify-center [&>svg]:size-5"
                      >
                        <AgentEngineIcon engine={agent.engine} />
                      </span>
                      <span className="min-w-0 flex-1 text-left text-body-small font-medium">
                        {agent.name}
                      </span>
                    </Button>
                    <TooltipLabel
                      tip={
                        connectionRequired
                          ? chinese
                            ? "请先登录账号或连接自定义 API"
                            : "Sign in or connect a custom API first"
                          : lastLegacy
                            ? chinese
                              ? "至少启用一个 Agent"
                              : "Keep at least one agent enabled"
                            : undefined
                      }
                    >
                      <Switch
                        aria-label={chinese ? `启用 ${agent.name}` : `Enable ${agent.name}`}
                        checked={
                          managed
                            ? (agent.enabled ?? false)
                            : ((snapshot?.engines ?? enabled)?.includes(agent.engine) ?? true)
                        }
                        disabled={
                          (!activation && !managed) ||
                          maintaining ||
                          updating !== undefined ||
                          snapshot?.states[agent.engine]?.phase === "preparing" ||
                          connectionRequired ||
                          !!lastLegacy
                        }
                        onCheckedChange={(checked) => {
                          navigate(() => {
                            if (managed) {
                              void configureEnabled(agent.engine, checked).catch(
                                (error: unknown) => {
                                  toast.error(
                                    errorGuidance(error, language) ??
                                      (chinese
                                        ? "未能更改智能体状态。请检查安装和登录状态后重试。"
                                        : "Could not change agent status. Check installation and sign-in first."),
                                  );
                                },
                              );
                              return;
                            }
                            if (!activation) return;
                            if (!checked) {
                              activation.disable(agent.engine);
                              return;
                            }
                            void activation
                              .enable(agent.engine, async (report) => {
                                report(chinese ? "正在检查智能体…" : "Checking agent…");
                                if (!client.getAcpAgent) throw new Error("ACP unavailable");
                                const profile = await client.getAcpAgent(agent.engine);
                                if (profile.engine !== agent.engine)
                                  throw new Error("ACP engine mismatch");
                                cache.setQueryData(["acp-agent-profile", agent.engine], profile);
                              })
                              .catch(() => {
                                /* 准备失败由共享状态显示，开关保持关闭。 */
                              });
                          });
                        }}
                      />
                    </TooltipLabel>
                  </div>
                  {snapshot?.states[agent.engine]?.phase === "failed" &&
                  (snapshot.engines.includes(agent.engine) || engine !== agent.engine) ? (
                    <p role="alert" className="px-2.5 pb-2 text-label text-danger">
                      {chinese ? "更新失败，请重试" : "Could not update. Try again."}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </nav>
          {managed ? (
            // 添加入口独立于滚动列表，Agent 较多时也能在栏底直接操作。
            <div className="mt-2 shrink-0 border-t border-separator pt-2.5 lg:mt-3">
              <Button
                type="button"
                variant="outline"
                contentAlign="center"
                className="w-full gap-2 px-2.5 font-medium shadow-sm"
                ref={addButton}
                disabled={maintaining}
                onClick={() => {
                  navigate(() => {
                    setAdding(true);
                  });
                }}
              >
                <Plus className="size-4" aria-hidden="true" />
                {chinese ? "添加 Agent" : "Add agent"}
              </Button>
            </div>
          ) : null}
        </aside>
        {engine ? (
          <div
            className="flex min-h-0 min-w-0 flex-col overflow-hidden"
            aria-label={chinese ? `${name} 配置` : `${name} settings`}
          >
            <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 border-b border-separator bg-panel px-4 py-3 sm:gap-x-3 sm:px-6">
              <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className="flex size-8 shrink-0 items-center justify-center rounded-surface border border-separator bg-raised shadow-sm [&>svg]:size-5"
                >
                  <AgentEngineIcon engine={engine} />
                </span>
                <h2 className="min-w-0 wrap-anywhere text-body font-semibold">{name}</h2>
              </div>
              {!updateVersion && version ? (
                <TooltipLabel tip={`v${version}`}>
                  <span className="settings-badge col-start-2 row-start-1 max-w-24 truncate font-mono tabular-nums text-subtle-foreground sm:max-w-36">
                    v{version}
                  </span>
                </TooltipLabel>
              ) : null}
              {selected &&
              (client.removeAcpAgent || (selected.canUpdate && client.updateAcpAgent)) ? (
                <AcpAgentMaintenance
                  key={`maintenance:${engine}`}
                  agent={selected}
                  updateVersion={updateVersion}
                  client={client}
                  zh={chinese}
                  disabled={updating !== undefined}
                  onPendingChange={setMaintaining}
                  navigate={navigate}
                  fallbackFocus={addButton}
                  onChanged={(page, removed) => {
                    void invalidateAcpPreviews(cache, engine);
                    void cache.cancelQueries({
                      queryKey: acpSettingsRefreshKey(engine),
                      exact: true,
                    });
                    cache.removeQueries({ queryKey: ["acp-agent-profile", engine], exact: true });
                    cache.removeQueries({ queryKey: ["acp-defaults", engine], exact: true });
                    cache.setQueryData(acpSettingsSnapshotKey(engine), null);
                    if (!removed)
                      void cache.invalidateQueries({
                        queryKey: acpSettingsRefreshKey(engine),
                        exact: true,
                      });
                    cache.setQueryData<AcpAgentCatalogPage>(["acp-agent-catalog"], page);
                    if (removed) {
                      toast.success(chinese ? "已移除 Agent" : "Agent removed");
                      requestAnimationFrame(() => addButton.current?.focus());
                    }
                  }}
                />
              ) : null}
            </header>
            <div
              data-slot="settings-detail-scroll"
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6"
            >
              {managed ? (
                detail
              ) : (
                <AcpEngineSettingsGate
                  key={engine}
                  client={client}
                  engine={engine}
                  language={language}
                >
                  {detail}
                </AcpEngineSettingsGate>
              )}
            </div>
          </div>
        ) : null}
      </div>
      <Dialog
        open={adding}
        onOpenChange={(open) => {
          if (!installing)
            navigate(() => {
              setAdding(open);
            });
        }}
      >
        <DialogContent
          closeLabel={chinese ? "关闭" : "Close"}
          closeDisabled={installing}
          // 触发按钮位于左栏，显式交给通用浮层恢复焦点，兼容 Safari 点击按钮不聚焦的行为。
          finalFocus={addButton}
          className="flex max-h-[min(44rem,calc(100dvh-2rem))] flex-col overflow-hidden sm:max-w-xl"
        >
          <DialogHeader>
            <DialogTitle>{chinese ? "添加 Agent" : "Add agent"}</DialogTitle>
          </DialogHeader>
          {adding ? (
            <AcpAgentPicker
              client={client}
              language={language}
              onPendingChange={setInstalling}
              onAdded={startSetup}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}

const noSubscribe = () => () => undefined;
const noSnapshot = () => undefined;
