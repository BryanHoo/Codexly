import { toast } from "./notifications.js";
import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SelectHTMLAttributes,
} from "react";
import { v4 as createUuid } from "uuid";
import {
  isAgentEngine,
  type AcpConfigPreview,
  type AcpConfigPreviewRequest,
  type AcpConfigValues,
  type AcpScheduledConfigView,
  type AgentEngine,
} from "@codexly/protocol";
import {
  AcpStartupCacheContext,
  overlayAcpConfig,
  useAcpPreviewCatalog,
} from "./acp-preview-cache.js";
import { AcpConfigOptions } from "./acp-config-options.js";
import { AcpScheduledAgentOptions } from "./acp-scheduled-agent-options.js";
import { Button } from "./button.js";
import { Checkbox } from "./checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog.js";
import type {
  AcpScheduledConfigClient,
  ScheduledConfigLabels,
} from "./acp-scheduled-config-contract.js";

function Field({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="text-label font-medium text-foreground">{label}</div>
      {description ? (
        <p className="text-caption leading-relaxed text-muted-foreground">{description}</p>
      ) : null}
      {children}
    </div>
  );
}
function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className="h-9 w-full cursor-pointer rounded-lg border border-separator bg-panel px-2.5 text-label text-foreground shadow-[var(--ui-shadow-control)] outline-none transition-[border-color,box-shadow] hover:border-separator-strong focus-visible:border-accent focus-visible:shadow-[var(--ui-shadow-focus)] disabled:cursor-not-allowed disabled:opacity-50"
    />
  );
}

/** 预览只作用于草稿；保存携带打开时的版本，不能覆盖其他页面刚提交的配置。 */
export function AcpScheduledConfigDialog({
  client,
  id,
  initial,
  labels,
  onClose,
  onSaved,
}: Readonly<{
  client: AcpScheduledConfigClient;
  id: string;
  initial: AcpScheduledConfigView;
  labels: ScheduledConfigLabels;
  onClose: () => void;
  onSaved: (view: AcpScheduledConfigView) => void | Promise<void>;
}>) {
  const [engine, setEngine] = useState<AgentEngine | "">(initial.config?.engine ?? "");
  const [preview, setPreview] = useState<AcpConfigPreview>();
  const [values, setValues] = useState<AcpConfigValues>(() => initial.config?.values ?? {});
  const useStartupCache = useContext(AcpStartupCacheContext);
  const catalog = useAcpPreviewCatalog();
  const cached = engine ? catalog[engine] : undefined;
  const shown =
    useStartupCache && engine
      ? { values, configOptions: overlayAcpConfig(cached?.configOptions ?? [], values) }
      : preview;

  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const active = useRef(true);
  const controller = useRef<AbortController | undefined>(undefined);
  const busy = useRef(false);
  const previewBusy = useRef(false);
  const attempt = useRef<{ signature: string; key: string } | undefined>(undefined);
  const lastPreview = useRef<{ engine: AgentEngine; input: AcpConfigPreviewRequest } | undefined>(
    undefined,
  );
  const load = async (selected: AgentEngine, input: AcpConfigPreviewRequest) => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    lastPreview.current = { engine: selected, input };
    previewBusy.current = true;
    setPreviewFailed(false);
    setPending(true);
    try {
      const result = await client.previewAcpConfig(initial.projectId, selected, input, {
        signal: request.signal,
      });
      // 关闭、切换引擎及后发预览都会使旧响应失效，即使底层未及时停止请求也不能污染草稿。
      if (active.current && controller.current === request && !request.signal.aborted)
        setPreview(result);
    } catch (cause) {
      if (active.current && controller.current === request && !request.signal.aborted) {
        setPreviewFailed(true);
        toast.error(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (active.current && controller.current === request) {
        previewBusy.current = false;
        setPending(false);
      }
    }
  };
  useEffect(() => {
    active.current = true;
    if (!useStartupCache && initial.config)
      void load(initial.config.engine, { values: initial.config.values });
    return () => {
      active.current = false;
      controller.current?.abort();
    };
    // 弹窗按计划身份挂载，initial 是打开时的不可变快照，后台刷新不能重置未保存草稿。
  }, []);
  const close = () => {
    if (busy.current) return;
    if (dirty) setDiscarding(true);
    else onClose();
  };
  const save = async () => {
    if (
      busy.current ||
      previewBusy.current ||
      !engine ||
      !shown ||
      previewFailed ||
      (!initial.config && !confirmed)
    )
      return;
    const input = {
      projectId: initial.projectId,
      engine,
      values: shown.values,
      expectedRevision: initial.config?.revision ?? 0,
      ...(!initial.config ? { confirmMigration: true } : {}),
    };
    const signature = JSON.stringify(input);
    if (attempt.current?.signature !== signature)
      attempt.current = { signature, key: createUuid() };
    busy.current = true;
    setSaving(true);
    try {
      const result = await client.setAcpScheduledConfig(id, input, {
        idempotencyKey: attempt.current.key,
      });
      if (active.current) await onSaved(result);
    } catch (cause) {
      if (active.current) toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      busy.current = false;
      if (active.current) setSaving(false);
    }
  };
  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent closeLabel={labels.cancel} closeDisabled={saving} className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{labels.configure}</DialogTitle>
            <DialogDescription>
              {initial.config ? labels.configure : labels.first}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] space-y-4 overflow-auto pr-1">
            <Field label={labels.agent}>
              <Select
                aria-label={labels.agent}
                value={engine}
                disabled={saving || pending}
                onChange={(event) => {
                  const selected = event.currentTarget.value;
                  if (!isAgentEngine(selected)) return;
                  setEngine(selected);
                  setDirty(true);
                  setConfirmed(false);
                  setPreview(undefined);
                  setValues({});
                  if (!useStartupCache) void load(selected, { values: {} });
                }}
              >
                <AcpScheduledAgentOptions engine={engine} placeholder={labels.choose} />
              </Select>
            </Field>
            {pending ? <p role="status">{labels.preview}</p> : null}
            {shown ? (
              <AcpConfigOptions
                engine={engine || undefined}
                client={client}
                Field={Field}
                Select={Select}
                options={shown.configOptions}
                disabled={saving || pending}
                onChange={(configId, value) => {
                  if (!engine || pending || busy.current) return;
                  setDirty(true);
                  if (useStartupCache) setValues((current) => ({ ...current, [configId]: value }));
                  else void load(engine, { values: shown.values, change: { configId, value } });
                }}
              />
            ) : null}
            {shown?.configOptions.length === 0 ? <p>{labels.empty}</p> : null}
            {!initial.config ? (
              <label className="flex items-center gap-2 text-label">
                <Checkbox
                  aria-label={labels.confirm}
                  disabled={saving || pending || !shown}
                  checked={confirmed}
                  onCheckedChange={(value) => {
                    setConfirmed(value === true);
                  }}
                />
                {labels.confirm}
              </label>
            ) : null}
            {previewFailed ? (
              <Button
                variant="ghost"
                onClick={() => {
                  const last = lastPreview.current;
                  if (last) void load(last.engine, last.input);
                }}
              >
                {labels.retry}
              </Button>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="ghost" disabled={saving} onClick={close}>
              {labels.cancel}
            </Button>
            <Button
              disabled={
                saving ||
                pending ||
                previewFailed ||
                !shown ||
                !engine ||
                (!initial.config && !confirmed)
              }
              onClick={() => {
                void save();
              }}
            >
              {labels.save}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {discarding ? (
        <Dialog open onOpenChange={setDiscarding}>
          <DialogContent closeLabel={labels.keep}>
            <DialogHeader>
              <DialogTitle>{labels.discardTitle}</DialogTitle>
              <DialogDescription>{labels.discardDescription}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="ghost"
                onClick={() => {
                  setDiscarding(false);
                }}
              >
                {labels.keep}
              </Button>
              <Button variant="destructive" onClick={onClose}>
                {labels.discard}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
