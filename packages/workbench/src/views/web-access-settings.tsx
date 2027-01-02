import { CodexlyMutationError } from "@codexly/client";
import { installCatalogFocusRefresh } from "@codexly/frontend-core/catalog-focus-refresh";
import { writeClipboardText } from "@codexly/frontend-core/clipboard";
import { openExternalUrl } from "@codexly/frontend-core/external-url";
import type { WebAccessChange } from "@codexly/protocol";
import { Button } from "@codexly/ui/core/button";
import { Input } from "@codexly/ui/core/input";
import { SettingsActions, SettingsGroup } from "@codexly/ui/core/settings-group";
import { Switch } from "@codexly/ui/core/switch";
import { TooltipLabel } from "@codexly/ui/core/tooltip";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, ExternalLink, Eye, EyeOff, RotateCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { notifyActionError, notifyActionSuccess } from "../action-notifications.js";
import { i18n, useTranslation } from "../i18n.js";
import { webAccess as en } from "../locales/en/settings-web-access.js";
import { webAccess as zhCN } from "../locales/zh-CN/settings-web-access.js";
import { useWorkbenchClient } from "../project-query-contracts.js";
import { SettingsField } from "./global-settings-fields.js";

// 只有本机设置会加载此面板。导航和已配对设备保留各自所需的少量常驻文案。
i18n.addResourceBundle("en", "settings", { access: en }, true);
i18n.addResourceBundle("zh-CN", "settings", { access: zhCN }, true);

const queryKey = ["web-access"] as const;

function copy(text: string, message: string) {
  void writeClipboardText(text).then(() => {
    notifyActionSuccess(message);
  }, notifyActionError);
}

function Address({ url, local = false }: Readonly<{ url: string; local?: boolean }>) {
  const { t } = useTranslation("settings");
  const label = t("access.copyAddress", { url });
  return (
    <div className="flex min-w-0 items-center gap-1">
      <code className="mr-1 min-w-0 select-text wrap-anywhere text-body-small">{url}</code>
      <TooltipLabel tip={label}>
        <Button
          type="button"
          size="icon-touch"
          variant="ghost"
          aria-label={label}
          onClick={() => {
            copy(url, t("access.copied"));
          }}
        >
          <Copy aria-hidden="true" />
        </Button>
      </TooltipLabel>
      {local ? (
        <TooltipLabel tip={t("access.open")}>
          <Button
            type="button"
            size="icon-touch"
            variant="ghost"
            aria-label={t("access.open")}
            onClick={() => void openExternalUrl(url).catch(notifyActionError)}
          >
            <ExternalLink aria-hidden="true" />
          </Button>
        </TooltipLabel>
      ) : null}
    </div>
  );
}

function KeyEditor({
  busy,
  setup,
  onCancel,
  onSave,
}: Readonly<{
  busy: boolean;
  setup: boolean;
  onCancel: () => void;
  onSave: (password: string) => void;
}>) {
  const { t } = useTranslation("settings");
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  const visibilityLabel = visible ? t("access.hide") : t("access.show");
  // 与宿主的 UTF-16 长度和英文大小写规则一致。禁止截断或修剪用户输入，避免保存意外密钥。
  const valid =
    password.length >= 16 &&
    password.length <= 128 &&
    /[A-Z]/u.test(password) &&
    /[a-z]/u.test(password) &&
    /[0-9]/u.test(password);
  const invalid = password !== "" && !valid;

  return (
    <form
      className="min-w-0 space-y-2 py-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !busy) onSave(password);
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-body-small font-medium" htmlFor="web-access-key">
          {t("access.newKey")}
        </label>
        <Button
          type="button"
          variant="secondary"
          size="touch"
          disabled={busy}
          onClick={() => {
            const bytes = crypto.getRandomValues(new Uint8Array(16));
            setPassword(
              "Aa1_" + Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join(""),
            );
          }}
        >
          {t("access.generate")}
        </Button>
      </div>
      <div className="flex min-w-0 items-center gap-1">
        <Input
          id="web-access-key"
          ref={input}
          type={visible ? "text" : "password"}
          variant="outline"
          className="flex-1 font-mono"
          value={password}
          aria-invalid={invalid}
          aria-describedby="web-access-requirements"
          autoComplete="new-password"
          autoCapitalize="none"
          spellCheck={false}
          disabled={busy}
          onChange={(event) => {
            setPassword(event.currentTarget.value);
          }}
        />
        <TooltipLabel tip={visibilityLabel}>
          <Button
            type="button"
            aria-label={visibilityLabel}
            aria-pressed={visible}
            variant="ghost"
            size="icon-touch"
            onClick={() => {
              setVisible(!visible);
            }}
          >
            {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </Button>
        </TooltipLabel>
        <Button
          type="button"
          variant="ghost"
          size="touch"
          disabled={!password}
          onClick={() => {
            copy(password, t("access.keyCopied"));
          }}
        >
          <Copy aria-hidden="true" />
          {t("access.copyKey")}
        </Button>
      </div>
      <p id="web-access-requirements" className="text-label leading-relaxed text-muted-foreground">
        <span className={invalid ? "text-danger" : undefined}>{t("access.keyHint")}</span>{" "}
        {t("access.copyHint")}
      </p>
      <SettingsActions>
        <Button type="button" variant="ghost" size="touch" onClick={onCancel} disabled={busy}>
          {t("actions.cancel")}
        </Button>
        <Button type="submit" size="touch" disabled={busy || !valid}>
          {busy ? t("actions.saving") : setup ? t("access.saveAndEnable") : t("access.saveKey")}
        </Button>
      </SettingsActions>
    </form>
  );
}

export default function WebAccessSettings({ desktop }: Readonly<{ desktop: boolean }>) {
  const { t } = useTranslation("settings");
  const client = useWorkbenchClient();
  const cache = useQueryClient();
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<"conflict" | "saveFailed" | null>(null);
  const { data, isError, isFetching, refetch } = useQuery({
    queryKey,
    queryFn: ({ signal }) => client.getWebAccess({ signal }),
    retry: false,
    gcTime: 0,
  });

  // 设置页可同时在桌面和本机浏览器打开。只在面板可见并重新获得焦点时补读，空闲时不轮询。
  useEffect(
    () =>
      installCatalogFocusRefresh(
        () => {
          if (!saving.current) void refetch({ cancelRefetch: false });
        },
        window,
        document,
      ),
    [refetch],
  );

  async function save(change: WebAccessChange) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    try {
      // 密钥仅从编辑器传给这一次请求，禁止写入共享偏好、MutationCache 或诊断事件。
      await cache.cancelQueries({ queryKey });
      const next = await client.updateWebAccess(change);
      cache.setQueryData(queryKey, next);
      if ("password" in change || !next.enabled) setEditing(false);
      notifyActionSuccess(t("actions.saved"));
    } catch (cause) {
      const conflict =
        cause instanceof CodexlyMutationError && cause.code === "WEB_ACCESS_CONFLICT";
      setError(conflict ? "conflict" : "saveFailed");
      if (conflict) await refetch();
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  const failure = isError ? "loadFailed" : error;
  const active = data?.enabled ? data : undefined;
  const lan = active?.lanPort != null;
  return (
    <section
      id="settings-panel-access"
      className="@container space-y-6"
      aria-busy={busy || isFetching}
    >
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">{t("access.web")}</h1>
        <TooltipLabel tip={t("access.refresh")}>
          <Button
            aria-label={t("access.refresh")}
            type="button"
            size="icon-touch"
            variant="ghost"
            disabled={isFetching || busy}
            onClick={() => {
              setError(null);
              void refetch();
            }}
          >
            <RotateCw
              className={isFetching ? "motion-safe:animate-spin" : undefined}
              aria-hidden="true"
            />
          </Button>
        </TooltipLabel>
      </div>
      {failure ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 text-body-small text-danger"
        >
          {t(`access.${failure}`)}
          {isError ? (
            <Button
              type="button"
              variant="secondary"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              {t("common:actions.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {!data && !isError ? <p role="status">{t("loading")}</p> : null}
      {data ? (
        <SettingsGroup title={t("access.local")}>
          {desktop ? (
            <SettingsField
              label={t("access.service")}
              description={t("access.serviceHint")}
              compactControl
            >
              <Switch
                aria-label={t("access.service")}
                checked={data.enabled}
                disabled={busy}
                onCheckedChange={(enabled) => void save({ enabled })}
              />
            </SettingsField>
          ) : null}
          {active ? (
            <SettingsField
              label={t("access.localAddress")}
              description={t("access.localHint")}
              compactControl
            >
              <Address url={active.localUrl} local />
            </SettingsField>
          ) : null}
        </SettingsGroup>
      ) : null}
      {active ? (
        <SettingsGroup
          title={t("sections.access")}
          {...(active.persistent ? {} : { description: t("access.sessionOnly") })}
        >
          <SettingsField
            label={t("access.enableLan")}
            description={
              lan ? t("access.lanHint") + " " + t("access.disconnect") : t("access.lanHint")
            }
            compactControl
          >
            {active.passwordSet ? (
              <Switch
                aria-label={t("access.enableLan")}
                checked={lan}
                disabled={busy}
                onCheckedChange={(lanEnabled) =>
                  void save({ revision: active.revision, lanEnabled })
                }
              />
            ) : !editing ? (
              <Button
                type="button"
                size="touch"
                disabled={busy}
                onClick={() => {
                  setEditing(true);
                }}
              >
                {t("access.setup")}
              </Button>
            ) : null}
          </SettingsField>
          {lan ? (
            <SettingsField
              label={t("access.lanAddress")}
              compactControl
              {...(active.lanUrls.length ? { description: t("access.pairHint") } : {})}
            >
              <div className="flex min-w-0 flex-col items-end gap-1">
                {active.lanUrls.length ? (
                  active.lanUrls.map((url) => <Address key={url} url={url} />)
                ) : (
                  <p className="max-w-xs text-label text-muted-foreground">
                    {t("access.noAddress", { port: active.lanPort })}
                  </p>
                )}
              </div>
            </SettingsField>
          ) : null}
          {editing ? (
            <KeyEditor
              setup={!active.passwordSet}
              busy={busy}
              onCancel={() => {
                setEditing(false);
                setError(null);
              }}
              onSave={(password) =>
                void save({
                  revision: active.revision,
                  password,
                  ...(active.passwordSet ? {} : { lanEnabled: true }),
                })
              }
            />
          ) : active.passwordSet ? (
            <SettingsField label={t("access.key")} description={t("access.keySet")} compactControl>
              <Button
                type="button"
                variant="secondary"
                size="touch"
                disabled={busy}
                onClick={() => {
                  setEditing(true);
                }}
              >
                {t("access.rotate")}
              </Button>
            </SettingsField>
          ) : null}
          <SettingsField
            label={t("access.files")}
            compactControl
            description={
              active.workspaceRestricted ? t("access.restricted") : t("access.filesHint")
            }
          >
            <Switch
              aria-label={t("access.files")}
              checked={active.allowExternalFiles}
              disabled={busy || active.workspaceRestricted}
              onCheckedChange={(allowExternalFiles) =>
                void save({ revision: active.revision, allowExternalFiles })
              }
            />
          </SettingsField>
        </SettingsGroup>
      ) : null}
    </section>
  );
}
