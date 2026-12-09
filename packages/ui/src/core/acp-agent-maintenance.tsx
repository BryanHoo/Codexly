import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { ArrowUp, RefreshCw, Trash2 } from "lucide-react";
import { v4 as uuid } from "uuid";
import type { AcpAgentCatalogPage } from "@codexly/protocol";
import { acpCatalogErrorMessage, type AcpCatalogClient } from "./acp-catalog-settings.js";
import { AcpStage, useAcpCatalogProgress } from "./acp-catalog-progress.js";
import { useAcpAgentUpdateRequest } from "./acp-composer-settings.js";
import { Button } from "./button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog.js";
import { SettingsSaveStatus } from "./settings-save-status.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.js";
import { toast } from "./notifications.js";

export function AcpAgentMaintenance({
  agent,
  updateVersion,
  client,
  zh,
  disabled,
  onPendingChange,
  onChanged,
  navigate,
  fallbackFocus,
}: Readonly<{
  agent: AcpAgentCatalogPage["agents"][number];
  updateVersion?: string | undefined;
  client: Partial<AcpCatalogClient>;
  zh: boolean;
  disabled: boolean;
  onPendingChange: (pending: boolean) => void;
  onChanged: (page: AcpAgentCatalogPage, removed: boolean) => void;
  navigate: (action: () => void) => void;
  fallbackFocus: RefObject<HTMLButtonElement | null>;
}>) {
  const [confirming, setConfirming] = useState(false);
  const [action, setAction] = useState<"update" | "remove">();
  const pending = useRef<Promise<boolean> | undefined>(undefined);
  const removeButton = useRef<HTMLButtonElement>(null);
  const removed = useRef(false);
  const progress = useAcpCatalogProgress(client, !!action);
  const current = progress?.operations.find((operation) => operation.engine === agent.engine);
  const run = (next: "update" | "remove") => {
    const mutate = next === "update" ? client.updateAcpAgent : client.removeAcpAgent;
    if (pending.current || !mutate) return;
    setAction(next);
    onPendingChange(true);
    pending.current = Promise.resolve()
      .then(() => mutate.call(client, agent.engine, { idempotencyKey: uuid() }))
      .then((result) => {
        if (next === "remove") {
          removed.current = true;
          setConfirming(false);
        } else {
          const installed = result.agents.find((entry) => entry.engine === agent.engine);
          if (!installed?.installedVersion) throw new Error("更新响应缺少已安装版本");
          // 直接使用宿主返回的安装记录，检查成功但版本相同也会给出明确反馈。
          if (installed.installedVersion === agent.installedVersion)
            toast.info(zh ? "Agent 已是最新版本" : "Agent is up to date");
          else toast.success(zh ? "已更新 Agent" : "Agent updated");
        }
        onChanged(result, next === "remove");
        return true;
      })
      .catch((error: unknown) => {
        if (next === "remove") {
          toast.error(zh ? "移除失败，请重试" : "Removal failed. Try again.");
        } else {
          toast.error(
            acpCatalogErrorMessage(
              error,
              zh,
              zh
                ? "ACP 宿主未能检查或安装更新。"
                : "The ACP host could not check for or install the update.",
            ),
          );
        }
        return false;
      })
      .finally(() => {
        pending.current = undefined;
        setAction(undefined);
        onPendingChange(false);
      });
  };
  const request = useAcpAgentUpdateRequest();
  const offer = request?.request;
  const startRequestedUpdate = useEffectEvent(() => {
    if (!request || !offer || offer.engine !== agent.engine || !agent.canUpdate) return;
    if (offer.installedVersion !== agent.installedVersion || pending.current) return;
    // 仅在目标详情就绪后消费请求，复用手动更新的进度、互斥和结果处理。
    request.consume(offer);
    run("update");
  });
  useEffect(() => {
    if (!disabled && !action) startRequestedUpdate();
  }, [disabled, action, offer, agent.engine, agent.canUpdate, agent.installedVersion]);
  const close = zh ? "关闭" : "Close";
  const updateLabel = zh ? "更新 Agent" : "Update agent";
  const version = agent.installedVersion;
  const updateNotice =
    version && updateVersion
      ? zh
        ? `当前 v${version}，可更新至 v${updateVersion}`
        : `Current v${version}. Update to v${updateVersion} available.`
      : undefined;
  const removeLabel = zh ? "移除 Agent" : "Remove agent";
  return (
    <>
      <div
        className={
          updateNotice
            ? "col-span-2 col-start-2 row-start-1 flex items-center justify-self-end gap-0.5"
            : "col-start-3 row-start-1 flex items-center gap-0.5"
        }
      >
        <SettingsSaveStatus
          status="idle"
          labels={{ saving: "", saved: "", saveError: "", retry: "" }}
          onRetry={() => undefined}
          beforeLeave={async () => {
            await pending.current;
            return true;
          }}
        />
        {agent.canUpdate && client.updateAcpAgent ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size={updateNotice ? "embedded" : "icon-compact"}
                className={updateNotice ? "settings-badge settings-version-update" : undefined}
                aria-label={updateLabel}
                aria-description={updateNotice}
                aria-busy={action === "update"}
                disabled={disabled || !!action}
                onClick={() => {
                  navigate(() => {
                    run("update");
                  });
                }}
              >
                {updateNotice ? (
                  <>
                    <span className="max-w-24 truncate font-mono tabular-nums sm:max-w-36">
                      v{version}
                    </span>
                    <span
                      className="grid size-4 shrink-0 place-items-center rounded-full bg-warning/15 text-warning"
                      data-testid="acp-update-available"
                      aria-hidden="true"
                    >
                      {action === "update" ? (
                        <RefreshCw className="size-3 motion-safe:animate-spin" />
                      ) : (
                        <ArrowUp className="size-3" strokeWidth={2.5} />
                      )}
                    </span>
                  </>
                ) : (
                  <RefreshCw
                    className={action === "update" ? "size-4 motion-safe:animate-spin" : "size-4"}
                    aria-hidden="true"
                  />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{updateNotice ?? updateLabel}</TooltipContent>
          </Tooltip>
        ) : null}
        {client.removeAcpAgent ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                ref={removeButton}
                type="button"
                variant="ghost"
                size="icon-compact"
                className="hover:text-danger"
                aria-label={removeLabel}
                disabled={disabled || !!action}
                onClick={() => {
                  navigate(() => {
                    setConfirming(true);
                  });
                }}
              >
                <Trash2 className="size-4" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{removeLabel}</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      {action === "update" ? (
        <div className="col-span-full row-start-2 mt-2">
          <AcpStage
            zh={zh}
            progress={current?.action === "update" ? current.progress : { stage: "checking" }}
          />
        </div>
      ) : null}
      {client.removeAcpAgent ? (
        <Dialog
          open={confirming}
          onOpenChange={(open) => {
            if (!action) setConfirming(open);
          }}
        >
          <DialogContent
            closeLabel={close}
            closeDisabled={!!action}
            finalFocus={() => (removed.current ? fallbackFocus.current : removeButton.current)}
          >
            <DialogHeader>
              <DialogTitle className="break-words">
                {zh ? `移除 ${agent.name}？` : `Remove ${agent.name}?`}
              </DialogTitle>
              <DialogDescription>
                {zh
                  ? "已保存的会话和本机安装的程序不会被删除。"
                  : "Saved conversations and programs installed outside Codexly will not be deleted."}
              </DialogDescription>
            </DialogHeader>
            {action === "remove" ? (
              <AcpStage zh={zh} progress={current?.progress ?? { stage: "removing" }} />
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={!!action}
                onClick={() => {
                  setConfirming(false);
                }}
              >
                {zh ? "取消" : "Cancel"}
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={!!action}
                onClick={() => {
                  run("remove");
                }}
              >
                {zh ? "移除" : "Remove"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
