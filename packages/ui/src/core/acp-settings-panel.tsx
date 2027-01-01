import { errorGuidance } from "@codexly/frontend-core/action-feedback";
import { TooltipLabel } from "./tooltip.js";
import { Plus } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./dialog.js";
import { toast } from "./notifications.js";
import { AcpAgentPicker, type AcpCatalogClient } from "./acp-catalog-settings.js";
import { AcpSetupSettingsContext } from "./acp-composer-settings.js";
import { AcpAgentMaintenance } from "./acp-agent-maintenance.js";
import { acpSettingsSnapshotKey, clearAcpAgentCache } from "./acp-preview-cache.js";
import { SettingsGroup } from "./settings-group.js";
import { useState, useRef, useContext, useEffect, useSyncExternalStore } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  isInstalledAcpAgent,
  type AcpAgentProfile,
  type AcpSettingsSnapshot,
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

const legacyAgents = [{ engine: "codex", name: "Codex" }] as const;

/** 共享紧凑主从布局；仅挂载选中的 Agent，保留保存屏障和原生准备边界。 */
export function AcpSettingsPanel({
  client,
  language,
  Field,
  Select,
  initialEngine,
  onDone,
}: Readonly<{
  client: Partial<AcpAuthClient & AcpCatalogClient> & AcpDefaultsClient;
  language: "zh-CN" | "en";
  initialEngine?: AgentEngine | undefined;
  onDone?: () => void;
}> &
  Pick<AcpConfigOptionsProps, "Field" | "Select">) {
  const setupRequest = useContext(AcpSetupSettingsContext);
  const [selection, setEngine] = useState(setupRequest?.engine ?? initialEngine);
  useEffect(() => {
    setupRequest?.consume();
  }, [setupRequest]);
  const [adding, setAdding] = useState(false);
  const selectInstalled = (engine: AgentEngine) => {
    setEngine(engine);
    setAdding(false);
  };
  const addButton = useRef<HTMLButtonElement>(null);
  const [installing, setInstalling] = useState(false);
  const [updating, setUpdating] = useState<{ engine: AgentEngine; enabled: boolean }>();
  const enabling = updating?.enabled ? updating.engine : undefined;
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
  const agents: readonly {
    engine: AgentEngine;
    name: string;
    enabled?: boolean;
    setupPending?: boolean;
  }[] = managed ? (catalog.data?.agents.filter(isInstalledAcpAgent) ?? []) : legacyAgents;
  // 普通设置优先展示已配置的助手，避免用户管理已有助手时顺带启用刚发现的 CLI。
  const current =
    agents.find((agent) => agent.engine === selection) ??
    agents.find((agent) => !agent.setupPending) ??
    agents[0];
  const engine = current?.engine;
  const selectedRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // 从引导或安装弹窗跳到列表末尾时，窄屏也要看得到选中的助手和开关。
    selectedRow.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [engine]);
  const selected = catalog.data?.agents.find((agent) => agent.engine === engine && agent.installed);
  // 与连接表单观察同一份身份，缓存命中或重新检测都能更新版本，停用时不主动握手。
  const { data } = useQuery<AcpAgentProfile | AcpSettingsSnapshot | null>({
    queryKey:
      engine === "codex" &&
      managed &&
      client.getAcpSettingsSnapshot &&
      client.refreshAcpSettingsSnapshot
        ? acpSettingsSnapshotKey(engine)
        : ["acp-agent-profile", engine],
    queryFn: skipToken,
    enabled: false,
  });
  const info = data && "profile" in data ? data.profile.agentInfo : data?.agentInfo;
  // 目录可能早于首次启动修复。Codex 优先使用握手版本，旧适配器的登记版本不能作为回退。
  const version =
    engine === "codex"
      ? (info?.version ??
        (selected?.args?.[0] === "app-server" ? selected.installedVersion : undefined))
      : (selected?.installedVersion ?? info?.version);
  const navigate = useSettingsNavigation();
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
          .filter((agent) => isInstalledAcpAgent(agent) && agent.enabled)
          .map((agent) => agent.engine),
      );
  }, [activation, managed, catalog.data]);
  const configureEnabled = async (target: AgentEngine, checked: boolean) => {
    const agent = catalog.data?.agents.find((agent) => agent.engine === target);
    if (!agent?.command || !client.configureAcpAgent) throw new Error("ACP unavailable");
    // 首次连接之后才交给工作区。自动启用不改变当前选中项，也不能覆盖别处的手动停用。
    if (checked && !agent.setupPending) setEngine(target);
    setUpdating({ engine: target, enabled: checked });
    try {
      const page = await client.configureAcpAgent({
        engine: target,
        name: agent.name,
        command: agent.command,
        args: agent.args ?? [],
        enabled: checked,
        ...(agent.setupPending ? { completeSetup: true } : {}),
      });
      cache.setQueryData<AcpAgentCatalogPage>(["acp-agent-catalog"], page);
      if (!page.agents.some((entry) => entry.engine === target && entry.enabled === checked))
        throw new Error("ACP registration changed");
      if (!checked) clearAcpAgentCache(cache, target);
    } finally {
      setUpdating(undefined);
    }
  };
  const pending = selected?.setupPending === true;
  const inactive = managed && !selected?.enabled && !pending;
  const detail =
    engine && enabling === engine && !pending ? (
      <p role="status" className="text-body-small text-muted-foreground">
        {chinese ? `正在启用 ${name}…` : `Enabling ${name}…`}
      </p>
    ) : inactive ? (
      <p className="text-body-small text-muted-foreground">
        {chinese
          ? `${name} 已停用，重新启用后可继续使用。`
          : `${name} is disabled. Turn it back on to resume using it.`}
      </p>
    ) : engine ? (
      <div className="space-y-7">
        <AcpAuthSettings
          key={engine}
          client={client}
          engine={engine}
          language={language}
          managed={managed}
          completeSetup={pending ? () => configureEnabled(engine, true) : undefined}
          onDone={
            onDone
              ? () => {
                  navigate(onDone);
                }
              : undefined
          }
          connectedContent={(defaults) => (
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
          )}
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
                ? "安装后会自动查找本机登录信息或 API 配置。确认连接后，助手将自动启用。"
                : "After installation, we’ll check for a local account or API configuration. The assistant turns on once connected."}
            </p>
          </header>
          <AcpAgentPicker
            client={client}
            language={language}
            inline
            onAdded={selectInstalled}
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
              const lastLegacy =
                !managed &&
                (snapshot?.engines ?? enabled)?.length === 1 &&
                (snapshot?.engines ?? enabled)?.includes(agent.engine);
              const isSelected = engine === agent.engine;
              return (
                <div
                  key={agent.engine}
                  ref={isSelected ? selectedRow : undefined}
                  data-active={isSelected ? "true" : undefined}
                  className={`settings-agent-row group/agent min-w-48 shrink-0 rounded-control lg:min-w-0 ${isSelected ? "" : "hover:bg-control-hover"}`}
                >
                  <div className="flex items-center gap-1 pr-2">
                    <Button
                      type="button"
                      variant="ghost"
                      aria-current={isSelected ? "page" : undefined}
                      disabled={maintaining || updating !== undefined}
                      className={`h-10 min-w-0 flex-1 justify-start gap-2.5 px-3 bg-transparent hover:bg-transparent ${isSelected ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                      onClick={() => {
                        if (!isSelected)
                          navigate(() => {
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
                      <span className="min-w-0 flex-1 truncate text-left text-body-small font-medium">
                        {agent.name}
                      </span>
                    </Button>
                    {agent.setupPending ? (
                      <span className="shrink-0 text-label text-muted-foreground" role="status">
                        {enabling === agent.engine
                          ? chinese
                            ? "启用中…"
                            : "Enabling…"
                          : chinese
                            ? "待配置"
                            : "Set up"}
                      </span>
                    ) : (
                      <TooltipLabel
                        tip={
                          lastLegacy
                            ? chinese
                              ? "至少启用一个 Agent"
                              : "Keep at least one agent enabled"
                            : undefined
                        }
                      >
                        <Switch
                          aria-label={chinese ? `启用 ${agent.name}` : `Enable ${agent.name}`}
                          aria-busy={updating?.engine === agent.engine}
                          checked={
                            managed
                              ? enabling === agent.engine || !!agent.enabled
                              : snapshot?.states[agent.engine]?.phase === "preparing" ||
                                ((snapshot?.engines ?? enabled)?.includes(agent.engine) ?? true)
                          }
                          disabled={
                            (!activation && !managed) ||
                            maintaining ||
                            updating !== undefined ||
                            snapshot?.states[agent.engine]?.phase === "preparing" ||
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
                                          ? "未能保存启用状态，请重试。"
                                          : "Could not save the agent setting. Try again."),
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
                    )}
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
                disabled={maintaining || updating !== undefined}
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
              {version ? (
                <TooltipLabel tip={`v${version}`}>
                  <span className="settings-badge col-start-2 row-start-1 max-w-24 truncate font-mono tabular-nums text-subtle-foreground sm:max-w-36">
                    v{version}
                  </span>
                </TooltipLabel>
              ) : null}
              {selected && client.removeAcpAgent ? (
                <AcpAgentMaintenance
                  key={`maintenance:${engine}`}
                  agent={selected}
                  client={client}
                  zh={chinese}
                  disabled={updating !== undefined}
                  onPendingChange={setMaintaining}
                  navigate={navigate}
                  fallbackFocus={addButton}
                  onChanged={(page) => {
                    clearAcpAgentCache(cache, engine);
                    cache.setQueryData<AcpAgentCatalogPage>(["acp-agent-catalog"], page);
                    toast.success(chinese ? "已移除 Agent" : "Agent removed");
                    requestAnimationFrame(() => addButton.current?.focus());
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
              onAdded={selectInstalled}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}

const noSubscribe = () => () => undefined;
const noSnapshot = () => undefined;
