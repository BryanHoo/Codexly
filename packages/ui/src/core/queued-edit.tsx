import { useState, type RefObject } from "react";
import { Button } from "./button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog.js";

export function useQueuedEdit<T extends { id: string; status: string }>(
  {
    queuedPrompts,
    editQueuedPrompt,
  }: {
    queuedPrompts: readonly T[];
    editQueuedPrompt: (prompt: T, beforeApply: () => boolean) => Promise<void>;
  },
  {
    routeScope,
    commandSurfaceRef,
    setMutationError,
  }: {
    routeScope: string;
    commandSurfaceRef: RefObject<HTMLDivElement | null>;
    setMutationError: (error: Error) => void;
  },
  hasInput: boolean,
  isCurrentScope: (scope: string) => boolean,
  t: (
    key:
      | "composer.editQueuedTooltip"
      | "composer.overwriteDraft"
      | "composer.confirmOverwrite"
      | "actions.cancel"
      | "actions.close",
  ) => string,
) {
  const [target, setTarget] = useState<{ scope: string; id: string; status: string }>();
  const selected =
    target?.scope === routeScope
      ? queuedPrompts.find((p) => p.id === target.id && p.status === target.status)
      : undefined;
  const run = async (prompt: T) => {
    const element = commandSurfaceRef.current;
    if (!element || element.inert) return;
    // 读取附件和修改队列期间阻止继续输入，失败时原草稿仍在。
    element.inert = true;
    try {
      await editQueuedPrompt(prompt, () => {
        element.inert = false;
        return isCurrentScope(routeScope);
      });
    } catch (error) {
      if (isCurrentScope(routeScope))
        setMutationError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      element.inert = false;
    }
  };
  return {
    request: (prompt: T) => {
      if (hasInput) setTarget({ scope: routeScope, id: prompt.id, status: prompt.status });
      else void run(prompt);
    },
    dialog: selected && (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) setTarget(undefined);
        }}
      >
        <DialogContent closeLabel={t("actions.close")} className="max-w-96 p-5">
          <DialogHeader>
            <DialogTitle>{t("composer.editQueuedTooltip")}</DialogTitle>
            <DialogDescription>{t("composer.overwriteDraft")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setTarget(undefined);
              }}
            >
              {t("actions.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setTarget(undefined);
                void run(selected);
              }}
            >
              {t("composer.confirmOverwrite")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    ),
  };
}
