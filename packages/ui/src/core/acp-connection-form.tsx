import { SettingsActions } from "./settings-group.js";
import { SettingsDropdown } from "./settings-dropdown.js";
import { useEffect, useRef, useState } from "react";
import type { AcpAgentProfile, AcpProviderPage } from "@codexly/protocol";
import { Button } from "./button.js";
import { Input } from "./input.js";
import { SettingsSaveStatus } from "./settings-save-status.js";

export interface AcpConnectionDraft {
  mode: "custom" | "native";
  providerId: string;
  apiType: string;
  baseUrl: string;
  apiKey: string;
  methodId: string;
}
export function connectionDraft(
  profile: AcpAgentProfile,
  providers: readonly AcpProviderPage["providers"][number][],
): AcpConnectionDraft {
  const provider =
    providers.find((item) => item.providerId === profile.connection?.providerId) ?? providers[0];
  return {
    mode: profile.connection?.baseUrl ? "custom" : "native",
    providerId: provider?.providerId ?? profile.connection?.providerId ?? "",
    apiType:
      profile.connection?.apiType ?? provider?.current?.apiType ?? provider?.supported[0] ?? "",
    baseUrl: profile.connection?.baseUrl ?? provider?.current?.baseUrl ?? "",
    apiKey: "",
    methodId:
      profile.authMethods.find(
        (method) => method.id === (profile.authStatus?.kind === "api_key" ? "api-key" : "chat-gpt"),
      )?.id ??
      profile.authMethods.find((method) => method.type !== "terminal")?.id ??
      "",
  };
}
const methodName = (id: string, name: string, chinese: boolean) =>
  id === "api-key"
    ? "API Key"
    : id === "chat-gpt"
      ? "ChatGPT"
      : id === "gateway"
        ? chinese
          ? "自定义 API"
          : "Custom API"
        : name;
const protocolName = (id: string) =>
  ({
    openai: "OpenAI Responses",
    "openai-chat-completions": "OpenAI Chat Completions",
    bedrock: "AWS Bedrock",
  })[id] ?? id;

/** 表单只持有本轮输入的密钥，成功、取消和卸载后不保留秘密。 */
export function AcpConnectionForm({
  profile,
  providers,
  loadProviders,
  language,
  activeConnection,
  dirty,
  setDirty,
  submit,
  logout,
  refresh,
}: Readonly<{
  profile: AcpAgentProfile;
  providers: readonly AcpProviderPage["providers"][number][];
  loadProviders?: (() => Promise<AcpProviderPage["providers"] | undefined>) | undefined;
  language: "zh-CN" | "en";
  activeConnection: boolean;
  dirty: boolean;
  setDirty: (dirty: boolean) => void;
  submit: (draft: AcpConnectionDraft, signal: AbortSignal) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<unknown>;
}>) {
  const chinese = language === "zh-CN";
  const [draft, setDraft] = useState(() => connectionDraft(profile, providers));
  const connected = activeConnection && !dirty;
  const requiresKey = profile.engine === "codex" && draft.mode === "custom";
  const missingKey = requiresKey && !draft.apiKey.trim();
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [failure, setFailure] = useState("");
  const active = useRef<{
    controller?: AbortController;
    pending?: Promise<boolean>;
    logout?: boolean;
  }>({});
  const form = useRef<HTMLFormElement>(null);
  const labels = {
    saving: connected
      ? chinese
        ? "正在退出…"
        : "Signing out…"
      : chinese
        ? "正在保存连接…"
        : "Saving connection…",
    saved: chinese ? "连接已保存" : "Connection saved",
    saveError: chinese ? "请先保存或取消连接修改" : "Save or cancel connection changes first",
    retry: chinese ? "重试" : "Retry",
  };
  useEffect(() => () => active.current.controller?.abort(), []);
  useEffect(() => {
    if (!dirty) setDraft(connectionDraft(profile, providers));
  }, [profile, providers, dirty]);
  const change = (patch: Partial<AcpConnectionDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setDirty(true);
    setStatus("idle");
    setFailure("");
  };
  const run = (leaving = connected) => {
    if (
      active.current.pending ||
      leaving !== connected ||
      (!leaving && (missingKey || !form.current?.reportValidity()))
    )
      return;
    const controller = new AbortController();
    active.current.controller = controller;
    active.current.logout = leaving;
    const input = { ...draft };
    setStatus("saving");
    setFailure("");
    active.current.pending = (leaving ? logout() : submit(input, controller.signal))
      .then(
        () => {
          if (controller.signal.aborted) return false;
          setDraft((current) => ({ ...current, apiKey: "" }));
          setDirty(false);
          setStatus(leaving ? "idle" : "saved");
          return true;
        },
        () => {
          if (!controller.signal.aborted) {
            setStatus("error");
            setFailure(
              leaving
                ? chinese
                  ? "退出尚未确认。请重试，或在 Agent 的本机设置中清理连接后重新检测。"
                  : "Sign-out could not be confirmed. Retry, or clear the connection in the agent's local settings and detect again."
                : chinese
                  ? "连接未保存，请检查地址、凭据和网络后重试。"
                  : "Connection was not saved. Check the address, credentials and network.",
            );
          }
          return false;
        },
      )
      .finally(() => {
        delete active.current.controller;
        delete active.current.pending;
        delete active.current.logout;
      });
  };
  const provider = providers.find((item) => item.providerId === draft.providerId);
  const methods = profile.authMethods.filter(
    (method) =>
      method.type !== "terminal" && method.id !== "gateway" && method.id !== "gateway-bedrock",
  );
  const apiKeyMethod = draft.methodId === "api-key";
  const [loadingProviders, setLoadingProviders] = useState(false);
  const busy = status === "saving" || loadingProviders;
  // 快照不包含供应商协议列表。用户主动选择或编辑自定义 API 时才唤醒适配器。
  const editProvider = async () => {
    if (!loadProviders) {
      change({ mode: "custom", apiKey: "" });
      return;
    }
    setLoadingProviders(true);
    try {
      const choices = await loadProviders();
      if (choices?.length) change({ ...connectionDraft(profile, choices), mode: "custom" });
    } finally {
      setLoadingProviders(false);
    }
  };
  const field =
    "settings-field-row grid min-w-0 gap-2 py-3 sm:grid-cols-[minmax(8rem,1fr)_minmax(0,22rem)] sm:items-center sm:gap-6";
  const configured =
    profile.connection?.hasCredentials && profile.connection.baseUrl === draft.baseUrl.trim();
  let keyPlaceholder = chinese
    ? "输入密钥（无鉴权服务可留空）"
    : "API key (optional for local services)";
  if (requiresKey) {
    keyPlaceholder =
      connected && configured
        ? chinese
          ? "已配置"
          : "Configured"
        : chinese
          ? "请输入 API Key（必填）"
          : "Enter API key (required)";
  } else if (configured) {
    keyPlaceholder = chinese ? "已配置，留空保留" : "Configured; leave blank to keep";
  }
  return (
    <form
      ref={form}
      data-slot="acp-connection-form"
      onSubmit={(event) => {
        event.preventDefault();
        run(false);
      }}
      className="min-w-0"
    >
      <SettingsSaveStatus
        status={status}
        labels={{ ...labels, saveError: failure || labels.saveError }}
        onRetry={() => {
          run();
        }}
        beforeLeave={async () => {
          if (!active.current.logout && draft.mode === "native" && active.current.controller) {
            active.current.controller.abort();
            await active.current.pending;
            return true;
          }
          return active.current.pending ?? true;
        }}
      />
      <fieldset disabled={busy || connected} className="min-w-0 divide-y divide-separator">
        <label className={field}>
          <span className="text-body-small font-medium">{chinese ? "连接方式" : "Connection"}</span>
          <SettingsDropdown
            label={chinese ? "连接方式" : "Connection"}
            disabled={busy || connected}
            value={draft.mode}
            onValueChange={(value) => {
              if (value === "custom") void editProvider();
              else if (value === "native") change({ mode: value, apiKey: "" });
            }}
            options={[
              {
                value: "custom",
                label: chinese ? "自定义 API" : "Custom API",
                disabled: providers.length === 0 && !loadProviders,
              },
              {
                value: "native",
                label: chinese ? "账号登录" : "Account sign-in",
                disabled: !!profile.providerRestoreFailed || activeConnection,
              },
            ]}
          />
        </label>
        {draft.mode === "custom" ? (
          <>
            {providers.length > 1 ? (
              <label className={field}>
                <span className="text-body-small font-medium">
                  {chinese ? "供应商" : "Provider"}
                </span>
                <SettingsDropdown
                  label={chinese ? "供应商" : "Provider"}
                  disabled={busy || connected}
                  value={draft.providerId}
                  onValueChange={(value) => {
                    const selected = providers.find((item) => item.providerId === value);
                    change({
                      providerId: value,
                      apiType: selected?.supported[0] ?? "",
                      baseUrl: selected?.current?.baseUrl ?? "",
                      apiKey: "",
                    });
                  }}
                  options={providers.map((item) => ({
                    value: item.providerId,
                    label: item.providerId,
                  }))}
                />
              </label>
            ) : null}
            <label className={field}>
              <span className="text-body-small font-medium">
                {chinese ? "API 协议" : "API protocol"}
              </span>
              <SettingsDropdown
                label={chinese ? "API 协议" : "API protocol"}
                disabled={busy || connected}
                value={draft.apiType}
                onValueChange={(value) => {
                  change({ apiType: value, apiKey: "" });
                }}
                options={(provider?.supported ?? (draft.apiType ? [draft.apiType] : [])).map(
                  (type) => ({
                    value: type,
                    label: protocolName(type),
                  }),
                )}
              />
            </label>
            <label className={field}>
              <span className="text-body-small font-medium">
                {chinese ? "API 地址" : "API URL"}
              </span>
              <Input
                variant="compact"
                required
                type="url"
                maxLength={16384}
                autoComplete="url"
                value={draft.baseUrl}
                onChange={(event) => {
                  // 地址变化后不能把为上一个服务输入的密钥发送给新服务。
                  change({ baseUrl: event.target.value, apiKey: "" });
                }}
                placeholder="https://api.example.com/v1"
              />
            </label>
            <label className={field}>
              <span className="text-body-small font-medium">API Key</span>
              <Input
                variant="compact"
                required={requiresKey}
                type="password"
                maxLength={16384}
                autoComplete="new-password"
                value={draft.apiKey}
                onChange={(event) => {
                  change({ apiKey: event.target.value });
                }}
                placeholder={keyPlaceholder}
              />
            </label>
          </>
        ) : (
          <>
            {methods.length ? (
              <label className={field}>
                <span className="text-body-small font-medium">
                  {chinese ? "登录方式" : "Sign-in method"}
                </span>
                <SettingsDropdown
                  label={chinese ? "登录方式" : "Sign-in method"}
                  disabled={busy || connected}
                  value={draft.methodId}
                  onValueChange={(value) => {
                    change({ methodId: value, apiKey: "" });
                  }}
                  options={methods.map((method) => ({
                    value: method.id,
                    label: methodName(method.id, method.name, chinese),
                  }))}
                />
              </label>
            ) : null}
            {connected ? null : apiKeyMethod ? (
              <label className={field}>
                <span className="text-body-small font-medium">API Key</span>
                <Input
                  variant="compact"
                  required
                  type="password"
                  autoComplete="new-password"
                  maxLength={16384}
                  value={draft.apiKey}
                  onChange={(event) => {
                    change({ apiKey: event.target.value });
                  }}
                  placeholder={chinese ? "输入 API Key" : "Enter API key"}
                />
              </label>
            ) : (
              <p className="py-2 text-label text-muted-foreground">
                {methods.length
                  ? chinese
                    ? "提交后将在运行 Agent 的电脑上打开登录窗口。"
                    : "Submitting opens sign-in on the computer running the agent."
                  : chinese
                    ? "使用本机 CLI 已保存的配置和凭据。"
                    : "Use configuration and credentials saved by the local CLI."}
              </p>
            )}
          </>
        )}
      </fieldset>
      <SettingsActions className="border-t border-separator py-3 max-sm:sticky max-sm:bottom-0 max-sm:bg-panel">
        {loadingProviders ? (
          <span role="status" className="text-label text-muted-foreground">
            {chinese ? "正在读取供应商…" : "Loading providers…"}
          </span>
        ) : null}
        {status === "saving" && !active.current.logout && draft.mode === "native" ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              active.current.controller?.abort();
              setStatus("idle");
            }}
          >
            {chinese ? "取消" : "Cancel"}
          </Button>
        ) : null}
        {!busy && !connected && dirty ? (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setDraft(connectionDraft(profile, providers));
              setDirty(false);
              setFailure("");
              setStatus("idle");
            }}
          >
            {chinese ? "取消修改" : "Cancel changes"}
          </Button>
        ) : null}
        {failure && !connected ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => {
              run();
            }}
          >
            {labels.retry}
          </Button>
        ) : null}
        {!busy && (connected || !dirty) ? (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setFailure("");
              setStatus("idle");
              void refresh();
            }}
          >
            {chinese ? "重新检测" : "Detect again"}
          </Button>
        ) : null}
        {connected && draft.mode === "custom" && (provider || loadProviders) ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => {
              void editProvider();
            }}
          >
            {chinese ? "修改供应商" : "Edit provider"}
          </Button>
        ) : null}
        {connected || (busy && active.current.logout) ? (
          <Button
            key="logout"
            variant="outline"
            type="button"
            disabled={busy}
            onClick={(event) => {
              // 退出完成时表单可在同一次点击内恢复提交按钮，拦住本次点击的默认提交。
              event.preventDefault();
              run(true);
            }}
          >
            {chinese ? "退出" : "Sign out"}
          </Button>
        ) : (
          <Button
            key="connect"
            type="submit"
            disabled={busy || missingKey || (draft.mode === "custom" && !draft.providerId)}
          >
            {busy
              ? chinese
                ? "正在处理…"
                : "Working…"
              : draft.mode === "custom"
                ? chinese
                  ? "保存连接"
                  : "Save connection"
                : apiKeyMethod
                  ? chinese
                    ? "保存 API Key"
                    : "Save API key"
                  : methods.length
                    ? chinese
                      ? "在浏览器中登录"
                      : "Sign in with browser"
                    : chinese
                      ? "使用本机配置"
                      : "Use local configuration"}
          </Button>
        )}
      </SettingsActions>
    </form>
  );
}
