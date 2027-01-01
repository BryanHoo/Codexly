import { errorGuidance } from "@codexly/frontend-core/action-feedback";
import { AcpConnectionStatus } from "./acp-connection-status.js";
import { SettingsGroup } from "./settings-group.js";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  acpSettingsRefreshKey,
  acpSettingsSnapshotKey,
  clearAcpConnectionCache,
  invalidateAcpPreviews,
  updateAcpPreviewOptions,
} from "./acp-preview-cache.js";
import { v4 as createUuid } from "uuid";
import {
  hasAcpAgentConnection,
  type AcpAgentProfile,
  type AcpAuthCredentials,
  type AcpDefaults,
  type AcpSettingsSnapshot,
  type AgentEngine,
} from "@codexly/protocol";
import { Button } from "./button.js";
import { AcpConnectionForm, type AcpConnectionDraft } from "./acp-connection-form.js";
import type { AcpProviderSettingsClient } from "./acp-provider-settings.js";
import { LoadingSkeleton } from "./loading-skeleton.js";
import { AcpAuthElicitation, type AcpAuthElicitationClient } from "./acp-auth-elicitation.js";

export interface AcpAuthClient extends Partial<AcpProviderSettingsClient> {
  logoutAcpAgent?: (engine: AgentEngine, options?: { idempotencyKey?: string }) => Promise<unknown>;
  getAcpSettingsSnapshot?: SnapshotRequest;
  refreshAcpSettingsSnapshot?: SnapshotRequest;
  getAcpAgent: (
    engine: AgentEngine,
    options?: { signal?: AbortSignal },
  ) => Promise<AcpAgentProfile>;
  authenticateAcpAgent: (
    engine: AgentEngine,
    methodId: string,
    options?: {
      idempotencyKey?: string;
      signal?: AbortSignal;
      credentials?: AcpAuthCredentials;
      attemptId?: string;
    },
  ) => Promise<unknown>;
  acpAuthElicitation: AcpAuthElicitationClient;
}
type SnapshotRequest = (
  engine: AgentEngine,
  options?: { signal?: AbortSignal },
) => Promise<AcpSettingsSnapshot | null>;

const emptyProviders = [] as const;

/** 原生账号只表示账号身份；实际 API 连接以应用覆盖 / 本机配置的优先级独立展示。 */
export function AcpAuthSettings({
  client,
  engine,
  language,
  connectedContent,
  completeSetup,
  onDone,
  managed = false,
}: Readonly<{
  client: Partial<AcpAuthClient>;
  engine: AgentEngine;
  language: "zh-CN" | "en";
  connectedContent?: (defaults?: AcpDefaults) => ReactNode;
  completeSetup?: (() => Promise<void>) | undefined;
  onDone?: (() => void) | undefined;
  managed?: boolean;
}>) {
  const chinese = language === "zh-CN";
  const cache = useQueryClient();
  const attempt = useRef<{ input: string; key: string } | undefined>(undefined);
  const [activeAttempt, setActiveAttempt] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const [activation, setActivation] = useState<"idle" | "failed" | "done">("idle");
  const supportsSnapshots =
    managed && !!client.getAcpSettingsSnapshot && !!client.refreshAcpSettingsSnapshot;
  const snapshotKey = acpSettingsSnapshotKey(engine);
  const refreshKey = acpSettingsRefreshKey(engine);
  const routeChanged = useRef(false);
  const snapshot = useQuery({
    queryKey: snapshotKey,
    enabled: supportsSnapshots,
    queryFn: async ({ signal }) => {
      const next = (await client.getAcpSettingsSnapshot?.(engine, { signal })) ?? null;
      signal.throwIfAborted();
      if (next && next.profile.engine !== engine) throw new Error("ACP engine mismatch");
      const previous = cache.getQueryData<AcpSettingsSnapshot | null>(snapshotKey);
      // 外部换地址或清空密钥不会经过保存流程，同地址缺少凭据时也要撤下旧模型。
      if (
        engine === "codex" &&
        (next?.profile.connection?.hasCredentials === false ||
          (previous !== undefined &&
            previous?.profile.connection?.baseUrl !== next?.profile.connection?.baseUrl))
      ) {
        routeChanged.current = true;
        clearAcpConnectionCache(cache, engine);
      }
      return next;
    },
    // Codex 全局配置可在应用外修改。每次进入设置都让宿主复核本地文件，避免一直复用旧地址或空快照。
    refetchOnMount: engine === "codex" || completeSetup ? "always" : true,
    staleTime: Infinity,
    retry: false,
  });
  // 首次配置、补读与手动检测共用同一个可取消请求。
  const live = useQuery({
    queryKey: refreshKey,
    enabled: false,
    queryFn: async ({ signal }) => {
      // 已有配置时检测失败保留原表单。首次读取模型失败则只查询身份，仍允许用户修复连接。
      const refreshed = await client
        .refreshAcpSettingsSnapshot?.(engine, { signal })
        .catch((error: unknown) => {
          if (signal.aborted || cache.getQueryData(snapshotKey) || !client.getAcpAgent) throw error;
          return null;
        });
      const value: AcpSettingsSnapshot | undefined =
        refreshed ??
        (client.getAcpAgent
          ? { profile: await client.getAcpAgent(engine, { signal }) }
          : undefined);
      signal.throwIfAborted();
      if (!value || value.profile.engine !== engine) throw new Error("ACP settings unavailable");
      return value;
    },
    gcTime: 0,
    retry: false,
  });
  const profile = useQuery({
    queryKey: ["acp-agent-profile", engine],
    enabled: !managed && !!client.getAcpAgent,
    queryFn: async ({ signal }) => {
      if (!client.getAcpAgent) throw new Error("ACP unavailable");
      const value = await client.getAcpAgent(engine, { signal });
      if (value.engine !== engine) throw new Error("ACP engine mismatch");
      return value;
    },
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const profileData = supportsSnapshots ? snapshot.data?.profile : profile.data;
  const profileFailed = supportsSnapshots
    ? live.isError && live.isFetchedAfterMount
    : profile.isError;
  const profileMessage = errorGuidance(supportsSnapshots ? live.error : profile.error, language);
  // 本机自定义地址可能只有 URL，首次配置直接补齐协议选项，让用户填入缺失的密钥。
  const missingKey = engine === "codex" && profileData?.connection?.hasCredentials === false;
  const loadProvidersOnMount =
    !!client.getAcpProviders &&
    ((!managed && profileData?.providerConfiguration === true) || (!!completeSetup && missingKey));
  const providers = useQuery({
    queryKey: ["acp-providers", engine],
    enabled: loadProvidersOnMount,
    queryFn: ({ signal }) =>
      client.getAcpProviders?.(engine, { signal }) ??
      Promise.reject(new Error("ACP providers unavailable")),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const activate = async () => {
    if (!completeSetup) return;
    setActivation("idle");
    setDirty(false);
    try {
      await completeSetup();
      setActivation("done");
    } catch {
      // 登录或密钥已保存，重试时只提交启用状态，不重复认证。
      setActivation("failed");
    }
  };
  const refresh = async (draft?: AcpConnectionDraft, signal?: AbortSignal) => {
    let updated: AcpAgentProfile | undefined;
    let refreshed: AcpSettingsSnapshot | undefined;
    if (supportsSnapshots) {
      const next = await live.refetch({ cancelRefetch: false });
      if (next.isError) throw new Error("Unable to refresh connection");
      refreshed = next.data;
      updated = refreshed?.profile;
    } else {
      const next = await profile.refetch({ cancelRefetch: false });
      if (next.isError) throw new Error("Unable to refresh connection");
      updated = next.data;
    }
    // 登录回执和身份复核之间仍可取消，取消后不能让迟到的结果触发首次启用。
    signal?.throwIfAborted();
    // 先确认检测结果属于刚提交的路由，再向设置页和新聊天发布模型，避免旧地址的结果回填缓存。
    const connected = hasAcpAgentConnection(updated);
    if (
      connected &&
      engine === "codex" &&
      draft?.mode === "custom" &&
      (updated?.connection?.baseUrl !== draft.baseUrl.trim() ||
        updated.connection.apiType !== draft.apiType)
    )
      throw new Error("ACP provider mismatch");
    if (refreshed) {
      const options = refreshed.defaults?.configOptions;
      if (!connected || (engine === "codex" && !options?.length))
        updateAcpPreviewOptions(cache, engine, []);
      else if (options?.length) updateAcpPreviewOptions(cache, engine, options);
      cache.setQueryData(snapshotKey, connected ? refreshed : { profile: refreshed.profile });
      cache.setQueryData(["acp-agent-profile", engine], refreshed.profile);
    } else if (connected) void invalidateAcpPreviews(cache, engine);
    if (
      updated?.providerConfiguration &&
      client.getAcpProviders &&
      (!managed || updated.providerRestoreFailed || providers.isError)
    )
      await providers.refetch({ cancelRefetch: false });
    if (connected && completeSetup) await activate();
    return updated;
  };
  const connected = hasAcpAgentConnection(profileData);
  const editing = engine === "codex" && connected && dirty;
  const showDefaults = connected && !editing && !completeSetup;
  const missingDefaults =
    showDefaults && supportsSnapshots && engine === "codex" && !snapshot.data?.defaults;
  const detect = () => refresh().catch(() => undefined);
  const settingUp = !!completeSetup;
  // 本机配置已带有效凭据时先完成启用，模型列表独立补读，避免模型服务暂时不可用时卡住流程。
  const loadConnection = useEffectEvent(() => {
    if (completeSetup) {
      if (connected && snapshot.isSuccess) void activate();
      else void detect();
    } else if (
      snapshot.isSuccess &&
      missingDefaults &&
      !live.isFetchedAfterMount &&
      !routeChanged.current
    )
      void detect();
  });
  useEffect(() => {
    if (!supportsSnapshots || snapshot.isFetchedAfterMount) loadConnection();
  }, [settingUp, supportsSnapshots, snapshot.isFetchedAfterMount]);
  const logout = async () => {
    if (!client.logoutAcpAgent) throw new Error("ACP logout unavailable");
    // 取消退出前启动的探测，避免继续用旧凭据的结果判断本次退出。
    const profileKey = ["acp-agent-profile", engine] as const;
    await Promise.all([
      cache.cancelQueries({ queryKey: refreshKey, exact: true }),
      cache.cancelQueries({ queryKey: profileKey, exact: true }),
    ]);
    await client.logoutAcpAgent(engine, { idempotencyKey: createUuid() });
    setActivation("idle");
    attempt.current = undefined;
    const updated = await refresh();
    if (!updated || hasAcpAgentConnection(updated))
      throw new Error("ACP connection is still active");
    cache.removeQueries({ queryKey: ["acp-defaults", engine], exact: true });
  };
  const submit = async (draft: AcpConnectionDraft, signal: AbortSignal) => {
    const input = JSON.stringify(draft);
    const key = attempt.current?.input === input ? attempt.current.key : createUuid();
    attempt.current = { input, key };
    if (supportsSnapshots) await cache.cancelQueries({ queryKey: refreshKey, exact: true });
    signal.throwIfAborted();
    if (draft.mode === "custom") {
      if (!client.configureAcpProvider) throw new Error("ACP providers unavailable");
      const url = new URL(draft.baseUrl.trim());
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
        throw new Error("Invalid URL");
      const apiKey = draft.apiKey.trim();
      if (engine === "codex" && !apiKey) throw new Error("API key is required");
      const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined;
      const page = await client.configureAcpProvider(
        engine,
        {
          providerId: draft.providerId,
          apiType: draft.apiType,
          baseUrl: draft.baseUrl.trim(),
          ...(headers ? { headers } : {}),
        },
        { idempotencyKey: key },
      );
      cache.setQueryData(["acp-providers", engine], page);
    } else if (draft.methodId && client.authenticateAcpAgent) {
      if (draft.methodId === "api-key" && !draft.apiKey.trim())
        throw new Error("API key is required");
      const attemptId = client.acpAuthElicitation ? key : undefined;
      setActiveAttempt(attemptId);
      try {
        await client.authenticateAcpAgent(engine, draft.methodId, {
          idempotencyKey: key,
          signal,
          ...(attemptId === undefined ? {} : { attemptId }),
          ...(draft.methodId === "api-key" ? { credentials: { apiKey: draft.apiKey } } : {}),
        });
      } finally {
        setActiveAttempt(undefined);
      }
      signal.throwIfAborted();
    }
    if (supportsSnapshots) {
      // 写入后先撤下旧账号的选项。保留表单直到确认新身份，避免检测失败时卸载并丢失草稿。
      updateAcpPreviewOptions(cache, engine, []);
      const profileKey = ["acp-agent-profile", engine] as const;
      await cache.cancelQueries({ queryKey: profileKey, exact: true });
      // 保留同一缓存条目，让正在观察身份的侧栏立即收到失效和后续的连接结果。
      cache.setQueryData(profileKey, null);
      cache.removeQueries({ queryKey: ["acp-defaults", engine], exact: true });
      // 写入后重新检测可能失败。保留表单所需的身份，避免取消草稿时重新显示旧路由的默认选项。
      if (engine === "codex")
        cache.setQueryData<AcpSettingsSnapshot>(snapshotKey, (previous) =>
          previous ? { profile: previous.profile } : undefined,
        );
    }
    const updated = await refresh(draft, signal);
    if (!hasAcpAgentConnection(updated)) throw new Error("ACP connection not confirmed");
    attempt.current = undefined;
    void cache.invalidateQueries({ queryKey: ["acp-defaults", engine], exact: true });
  };
  const reading =
    live.isFetching || profile.isFetching || (supportsSnapshots && snapshot.isFetching);
  if (managed && !completeSetup && !profileData && !profileFailed && !reading)
    return (
      <SettingsGroup
        title={chinese ? "连接配置" : "Connection settings"}
        headingAccessory={
          <span
            role="status"
            aria-label={chinese ? "连接状态" : "Connection status"}
            className="settings-badge text-muted-foreground"
          >
            {chinese ? "待配置" : "Setup required"}
          </span>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3 py-3">
          <p className="min-w-0 flex-1 basis-56 text-body-small text-muted-foreground">
            {chinese
              ? "点击「设置连接」读取本机配置，再按提示登录或配置自定义 API。"
              : "Load local settings, then sign in or configure a custom API if supported."}
          </p>
          <Button type="button" onClick={() => void detect()}>
            {chinese ? "设置连接" : "Set up connection"}
          </Button>
        </div>
      </SettingsGroup>
    );
  if (!profileData && (profileFailed || (!supportsSnapshots && !client.getAcpAgent)))
    return (
      <div role="alert" className="flex items-center justify-between text-label">
        <span>
          {profileMessage ??
            (chinese
              ? "无法读取连接配置，请检查智能体是否已安装并重试。"
              : "Cannot read connection settings. Check that the agent is installed and try again.")}
        </span>
        <Button type="button" variant="ghost" onClick={() => void detect()}>
          {chinese ? "重试" : "Retry"}
        </Button>
      </div>
    );
  if (
    !profileData ||
    (supportsSnapshots && snapshot.isFetching && !snapshot.isFetchedAfterMount) ||
    // 表单主动切换到自定义 API 时必须保留正在编辑的表单，由表单自身显示加载状态。
    (loadProvidersOnMount && providers.isPending && providers.fetchStatus !== "idle")
  )
    return (
      <LoadingSkeleton
        variant={supportsSnapshots ? "settings-fields" : "settings"}
        label={chinese ? "正在读取连接…" : "Loading connection…"}
        className="p-0"
      />
    );
  const failed = profileData.providerRestoreFailed ?? (providers.isError || profileFailed);
  // 仅从本机文件读取地址时还没有协商供应商能力，检测失败后不能开放无法保存的表单。
  const canRepair = failed && profileData.providerConfiguration && profileData.connection?.baseUrl;
  return (
    <>
      {activation === "done" && connected && !dirty && onDone ? (
        <div className="flex items-center justify-between gap-3">
          <p role="status" className="text-body-small font-medium">
            {chinese ? "已启用，可以开始聊天了。" : "Assistant enabled. You’re ready to chat."}
          </p>
          <Button type="button" onClick={onDone}>
            {chinese ? "完成" : "Done"}
          </Button>
        </div>
      ) : null}
      <SettingsGroup
        title={chinese ? "连接配置" : "Connection settings"}
        headingAccessory={
          <AcpConnectionStatus
            profile={failed ? undefined : profileData}
            connected={connected && !failed && !editing}
            editing={editing}
            cached={supportsSnapshots && !live.isFetchedAfterMount}
            chinese={chinese}
          />
        }
      >
        {profileFailed ? (
          <p role="alert" className="py-2 text-label text-danger">
            {profileMessage ? `${profileMessage} ` : null}
            {chinese
              ? "重新检测失败，正在显示上次读取的配置。"
              : "Check failed. Showing the last loaded settings."}
          </p>
        ) : null}
        {profileData.providerRestoreFailed ? (
          <p role="alert" className="py-2 text-label text-danger">
            {chinese
              ? "供应商连接失败，请修改 API 地址或密钥后保存，或重新检测。"
              : "Provider connection failed. Update the API URL or key and save, or detect again."}
          </p>
        ) : null}
        {providers.isError ? (
          <p role="alert" className="py-2 text-label text-danger">
            {chinese
              ? "API 供应商读取失败，请重新检测。"
              : "Could not read API providers. Detect again to retry."}
          </p>
        ) : null}
        {activation === "failed" && connected && completeSetup ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 py-2 text-body-small"
          >
            <span>
              {chinese ? "已配置，但启用失败。" : "Configured, but could not enable the assistant."}
            </span>
            <Button type="button" onClick={() => void activate()}>
              {chinese ? "重试启用" : "Retry activation"}
            </Button>
          </div>
        ) : null}
        {connected && completeSetup ? null : (
          <AcpConnectionForm
            profile={profileData}
            providers={providers.data?.providers ?? emptyProviders}
            loadProviders={
              (profileData.providerConfiguration || missingKey) &&
              client.getAcpProviders &&
              !providers.data
                ? async () => (await providers.refetch({ cancelRefetch: false })).data?.providers
                : undefined
            }
            language={language}
            activeConnection={(connected || (missingKey && !completeSetup)) && !canRepair}
            dirty={dirty}
            setDirty={setDirty}
            submit={submit}
            logout={logout}
            refresh={detect}
          />
        )}
        {activeAttempt && client.acpAuthElicitation ? (
          <AcpAuthElicitation
            key={activeAttempt}
            attemptId={activeAttempt}
            engine={engine}
            request={client.acpAuthElicitation.bind(client)}
            language={language}
          />
        ) : null}
      </SettingsGroup>
      {missingDefaults && live.isFetching ? (
        <LoadingSkeleton
          variant="settings-fields"
          label={chinese ? "正在读取会话默认配置…" : "Loading session defaults…"}
        />
      ) : missingDefaults && live.isSuccess ? (
        <p role="status" className="text-label text-muted-foreground">
          {chinese
            ? "未能读取 Codex 会话默认配置，请稍后重新检测模型列表。"
            : "Could not load Codex session defaults. Check again later to reload the model list."}
        </p>
      ) : showDefaults && (!supportsSnapshots || snapshot.data?.defaults || live.isSuccess) ? (
        connectedContent?.(snapshot.data?.defaults)
      ) : null}
    </>
  );
}
