import { CodexlyMutationError } from "@codexly/client";
import type { ServerConnection, ServerConnectionChange } from "@codexly/protocol";
import { Button } from "@codexly/ui/core/button";
import { Input } from "@codexly/ui/core/input";
import { SettingsActions, SettingsGroup } from "@codexly/ui/core/settings-group";
import { TooltipLabel } from "@codexly/ui/core/tooltip";
import { ArrowDown, ArrowUp, Monitor, Pencil, Plus, Server, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { i18n, useTranslation } from "../i18n.js";
import { servers as en } from "../locales/en/settings-servers.js";
import { servers as zhCN } from "../locales/zh-CN/settings-servers.js";
import { useServerConnections, type WorkbenchServer } from "./server-connections.js";

i18n.addResourceBundle("en", "settings", { servers: en }, true);
i18n.addResourceBundle("zh-CN", "settings", { servers: zhCN }, true);

type Editor = { type: "add" } | { type: "edit" | "repair" | "remove"; server: ServerConnection };

function ServerEditor({
  editor,
  busy,
  save,
  cancel,
  failure,
  clearFailure,
}: Readonly<{
  editor: Editor;
  busy: boolean;
  save: (change: ServerConnectionChange) => void;
  cancel: () => void;
  failure: string | undefined;
  clearFailure: () => void;
}>) {
  const { t } = useTranslation("settings");
  const server = editor.type === "add" ? undefined : editor.server;
  const [name, setName] = useState(server?.name ?? "");
  const [address, setAddress] = useState(server?.address ?? "");
  const [code, setCode] = useState("");
  const keyRequired = !server || editor.type === "repair" || address.trim() !== server.address;
  const input = useRef<HTMLInputElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    (input.current ?? cancelButton.current)?.focus();
  }, []);
  const keyError = failure === "PAIRING_FAILED";
  const addressError =
    failure !== undefined && (failure.startsWith("CONNECTION_") || failure === "INVALID_REQUEST");
  useEffect(() => {
    if (failure)
      input.current?.form?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
  }, [failure]);
  const close = (
    <Button
      ref={cancelButton}
      type="button"
      variant="ghost"
      size="touch"
      disabled={busy}
      onClick={cancel}
    >
      {t("actions.cancel")}
    </Button>
  );
  if (editor.type === "remove") {
    return (
      <div className="space-y-3 py-4">
        <p className="text-body-small wrap-anywhere">
          {t("servers.removeHint", { name: editor.server.name })}
        </p>
        <SettingsActions>
          {close}
          <Button
            type="button"
            variant="destructive"
            size="touch"
            disabled={busy}
            onClick={() => {
              save({ type: "remove", id: editor.server.id });
            }}
          >
            {t("servers.confirm")}
          </Button>
        </SettingsActions>
      </div>
    );
  }
  return (
    <form
      className="space-y-3 py-4"
      onInput={clearFailure}
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !address.trim() || !name.trim() || (keyRequired && !code)) return;
        const fields = { name: name.trim(), address: address.trim() };
        save(
          server
            ? { type: "edit", id: server.id, ...fields, ...(code ? { code } : {}) }
            : { type: "add", ...fields, code },
        );
      }}
    >
      <h3 className="text-body-small font-semibold">{t(`servers.${editor.type}`)}</h3>
      <fieldset
        disabled={busy}
        className="grid min-w-0 grid-cols-1 gap-3 text-body-small sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
      >
        <label className="min-w-0 space-y-1">
          <span>{t("servers.name")}</span>
          <Input
            ref={editor.type === "repair" ? undefined : input}
            required
            maxLength={64}
            value={name}
            autoComplete="off"
            placeholder={t("servers.nameHint")}
            onChange={(e) => {
              setName(e.currentTarget.value);
            }}
          />
        </label>
        <label className="min-w-0 space-y-1">
          <span>{t("servers.address")}</span>
          <Input
            required
            inputMode="url"
            aria-invalid={addressError}
            aria-describedby={addressError ? "server-error" : undefined}
            maxLength={128}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            value={address}
            placeholder={t("servers.addressHint")}
            onChange={(e) => {
              setAddress(e.currentTarget.value);
            }}
          />
        </label>
        <label className="min-w-0 space-y-1 sm:col-span-2">
          <span>{t("servers.code")}</span>
          <Input
            ref={editor.type === "repair" ? input : undefined}
            type="password"
            aria-invalid={keyError}
            aria-describedby={keyError ? "server-error" : undefined}
            autoComplete="new-password"
            required={keyRequired}
            maxLength={512}
            value={code}
            placeholder={keyRequired ? "" : t("servers.codeHint")}
            onChange={(e) => {
              setCode(e.currentTarget.value);
            }}
          />
        </label>
      </fieldset>
      <p className="text-label text-muted-foreground">{t("servers.trust")}</p>
      <SettingsActions>
        {close}
        <Button
          type="submit"
          size="touch"
          disabled={busy || !name.trim() || !address.trim() || (keyRequired && !code)}
        >
          {busy ? t("actions.saving") : server ? t("actions.save") : t("servers.pair")}
        </Button>
      </SettingsActions>
    </form>
  );
}

function ServerRow({
  server,
  index,
  servers,
  disabled,
  open,
  save,
}: Readonly<{
  server: WorkbenchServer;
  index: number;
  servers: readonly WorkbenchServer[];
  disabled: boolean;
  open: (editor: Editor) => void;
  save: (change: ServerConnectionChange) => void;
}>) {
  const { t } = useTranslation("settings");
  const { name, id, session } = server;
  const status = session?.status ?? "connecting";
  const move = (offset: number) => {
    const ids = servers.map((item) => item.id);
    ids.splice(index, 1);
    ids.splice(index + offset, 0, id);
    save({ type: "order", ids });
  };
  const buttons = [
    {
      icon: Pencil,
      label: t("servers.editName", { name }),
      run: () => {
        open({ type: "edit", server });
      },
    },
    ...(servers.length < 2
      ? []
      : [
          {
            icon: ArrowUp,
            label: t("servers.up", { name }),
            run: () => {
              move(-1);
            },
            unavailable: index === 0,
          },
          {
            icon: ArrowDown,
            label: t("servers.down", { name }),
            run: () => {
              move(1);
            },
            unavailable: index === servers.length - 1,
          },
        ]),
    {
      icon: Trash2,
      label: t("servers.remove", { name }),
      run: () => {
        open({ type: "remove", server });
      },
    },
  ];
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 py-3"
      role="group"
      aria-label={name}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <Server aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-body-small font-medium wrap-anywhere">{name}</span>
            <span
              className={
                status === "online"
                  ? "text-label text-task-completed"
                  : "text-label text-muted-foreground"
              }
            >
              {t(`serverStatus.${status}`)}
            </span>
          </div>
          <span className="select-text text-label text-muted-foreground wrap-anywhere">
            {server.address}
          </span>
        </div>
      </div>
      <SettingsActions className="ml-auto gap-1">
        {status === "unauthorized" || status === "changed" ? (
          <Button
            size="touch"
            variant="secondary"
            disabled={disabled}
            onClick={() => {
              open({ type: "repair", server });
            }}
          >
            {t("servers.repair")}
          </Button>
        ) : null}
        {status === "offline" ? (
          <Button size="touch" variant="secondary" disabled={disabled} onClick={session?.reconnect}>
            {t("servers.reconnect")}
          </Button>
        ) : null}
        <Button
          size="touch"
          variant="ghost"
          disabled={disabled}
          onClick={() => {
            save({ type: "enable", id, enabled: !server.enabled });
          }}
        >
          {server.enabled ? t("servers.disconnect") : t("servers.reconnect")}
        </Button>
        {buttons.map(({ icon: Icon, label, run, ...button }) => (
          <TooltipLabel key={label} tip={label}>
            <Button
              variant="ghost"
              size="icon-touch"
              aria-label={label}
              disabled={disabled || ("unavailable" in button && button.unavailable)}
              onClick={run}
            >
              <Icon aria-hidden="true" />
            </Button>
          </TooltipLabel>
        ))}
      </SettingsActions>
    </div>
  );
}

export default function ServerSettings() {
  const connections = useServerConnections();
  const { t } = useTranslation("settings");
  const [editor, setEditor] = useState<Editor>();
  const editingRevision = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  if (!connections?.available) return null;
  const { servers, revision, error, refetch, save } = connections;
  const open = (next?: Editor) => {
    editingRevision.current = next ? revision : undefined;
    setFailure(undefined);
    setEditor(next);
  };
  const submit = async (change: ServerConnectionChange) => {
    if (!revision || busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      // 编辑开始后，其他窗口刷新了列表也不能用新的修订号覆盖对方的修改。
      await save(editingRevision.current ?? revision, change);
      open();
    } catch (cause) {
      const code =
        cause instanceof CodexlyMutationError && Object.hasOwn(en.errors, cause.code)
          ? cause.code
          : "save";
      if (code === "CONNECTION_CONFLICT") open();
      setFailure(code);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section id="settings-panel-servers" className="space-y-5">
      <h1 className="text-xl font-semibold">{t("sections.servers")}</h1>
      <SettingsGroup
        title={t("servers.group")}
        description={t("servers.description")}
        headingAccessory={
          <Button
            type="button"
            size="touch"
            variant={editor ? "ghost" : "default"}
            disabled={busy || !!editor || !revision}
            onClick={() => {
              open({ type: "add" });
            }}
          >
            <Plus aria-hidden="true" />
            {t("servers.add")}
          </Button>
        }
      >
        <div className="flex items-center gap-2.5 py-3 text-body-small font-medium">
          <Monitor aria-hidden="true" className="size-4 text-muted-foreground" />
          {t("serverStatus.local")}
        </div>
        {error ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 py-3 text-body-small text-danger"
          >
            {t("servers.loadError")}
            <Button variant="ghost" size="touch" onClick={() => void refetch()}>
              {t("common:actions.retry")}
            </Button>
          </div>
        ) : !revision ? (
          <p role="status" className="py-3 text-body-small">
            {t("loading")}
          </p>
        ) : null}
        {editor && (
          <ServerEditor
            editor={editor}
            failure={failure}
            clearFailure={() => {
              setFailure(undefined);
            }}
            busy={busy}
            cancel={() => {
              open();
            }}
            save={(change) => void submit(change)}
          />
        )}
        {failure && (
          <p role="alert" id="server-error" className="py-3 text-body-small text-danger">
            {t(`servers.errors.${failure}`)}
          </p>
        )}
        {servers.map((server, index) => (
          <ServerRow
            key={server.id}
            server={server}
            index={index}
            servers={servers}
            open={open}
            disabled={busy || !!editor}
            save={(change) => void submit(change)}
          />
        ))}
      </SettingsGroup>
    </section>
  );
}
