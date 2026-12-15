import { useRef, useState, type RefObject } from "react";
import { Trash2 } from "lucide-react";
import { v4 as uuid } from "uuid";
import type { AcpAgentCatalogPage } from "@codexly/protocol";
import type { AcpCatalogClient } from "./acp-catalog-settings.js";
import { AcpStage, useAcpCatalogProgress } from "./acp-catalog-progress.js";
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
  client,
  zh,
  disabled,
  onPendingChange,
  onChanged,
  navigate,
  fallbackFocus,
}: Readonly<{
  agent: AcpAgentCatalogPage["agents"][number];
  client: Partial<AcpCatalogClient>;
  zh: boolean;
  disabled: boolean;
  onPendingChange: (pending: boolean) => void;
  onChanged: (page: AcpAgentCatalogPage) => void;
  navigate: (action: () => void) => void;
  fallbackFocus: RefObject<HTMLButtonElement | null>;
}>) {
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const pending = useRef<Promise<void> | undefined>(undefined);
  const removeButton = useRef<HTMLButtonElement>(null);
  const removed = useRef(false);
  const progress = useAcpCatalogProgress(client, removing);
  const current = progress?.operations.find((operation) => operation.engine === agent.engine);
  const remove = () => {
    const mutate = client.removeAcpAgent;
    if (pending.current || !mutate) return;
    setRemoving(true);
    onPendingChange(true);
    pending.current = Promise.resolve()
      .then(() => mutate.call(client, agent.engine, { idempotencyKey: uuid() }))
      .then((result) => {
        removed.current = true;
        setConfirming(false);
        onChanged(result);
      })
      .catch(() => {
        toast.error(zh ? "移除失败，请重试" : "Removal failed. Try again.");
      })
      .finally(() => {
        pending.current = undefined;
        setRemoving(false);
        onPendingChange(false);
      });
  };
  const close = zh ? "关闭" : "Close";
  const removeLabel = zh ? "移除 Agent" : "Remove agent";
  return (
    <>
      <div className="col-start-3 row-start-1 flex items-center gap-0.5">
        <SettingsSaveStatus
          status="idle"
          labels={{ saving: "", saved: "", saveError: "", retry: "" }}
          onRetry={() => undefined}
          beforeLeave={async () => {
            await pending.current;
            return true;
          }}
        />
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
                disabled={disabled || removing}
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
      {client.removeAcpAgent ? (
        <Dialog
          open={confirming}
          onOpenChange={(open) => {
            if (!removing) setConfirming(open);
          }}
        >
          <DialogContent
            closeLabel={close}
            closeDisabled={removing}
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
            {removing ? (
              <AcpStage zh={zh} progress={current?.progress ?? { stage: "removing" }} />
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={removing}
                onClick={() => {
                  setConfirming(false);
                }}
              >
                {zh ? "取消" : "Cancel"}
              </Button>
              <Button type="button" variant="destructive" disabled={removing} onClick={remove}>
                {zh ? "移除" : "Remove"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
