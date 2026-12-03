import type { AgentTask } from "@codexly/protocol";

import { useTranslation } from "../../../i18n/i18n.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../shared/components/core/dialog.js";

type TaskDeleteDialogProps = Readonly<{
  isPending: boolean;
  onClose: () => void;
  onDelete: () => void;
  task: AgentTask;
}>;

type TaskDeleteConfirmationDialogProps = Readonly<{
  confirmLabel: string;
  description: string;
  isPending: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
}>;

export function TaskDeleteConfirmationDialog({
  confirmLabel,
  description,
  isPending,
  onClose,
  onConfirm,
  title,
}: TaskDeleteConfirmationDialogProps) {
  const { t } = useTranslation("workbench");

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !isPending) onClose();
      }}
      open
    >
      <DialogContent
        closeLabel={t("actions.close")}
        closeDisabled={isPending}
        aria-labelledby="task-delete-confirmation-title"
        className="max-w-96 p-5"
        onEscapeKeyDown={(event) => {
          if (isPending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (isPending) event.preventDefault();
        }}
      >
        <DialogHeader>
          {/* 标题预留与固定关闭按钮相同的行高，让文字与图标中心对齐，说明正文从下一行开始。 */}
          <DialogTitle className="flex min-h-8 items-center" id="task-delete-confirmation-title">
            {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="pt-1">
          <Button disabled={isPending} onClick={onClose} size="sm" type="button" variant="ghost">
            {t("actions.cancel")}
          </Button>
          <Button
            disabled={isPending}
            onClick={onConfirm}
            size="sm"
            type="button"
            variant="destructive"
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TaskDeleteDialog({ isPending, onClose, onDelete, task }: TaskDeleteDialogProps) {
  const { t } = useTranslation("workbench");

  return (
    <TaskDeleteConfirmationDialog
      confirmLabel={t("sidebar.deletePermanently")}
      description={t("sidebar.deleteTaskDescription", { task: task.title })}
      isPending={isPending}
      onClose={onClose}
      onConfirm={onDelete}
      title={t("sidebar.deleteTaskTitle")}
    />
  );
}
