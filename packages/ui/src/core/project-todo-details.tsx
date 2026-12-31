import { Trash2, X } from "lucide-react";
import { Button } from "./button.js";
import { PopoverClose, PopoverContent } from "./popover.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog.js";
import type { ProjectTodoRecord } from "./project-todo-store.js";
import { getProjectTodoSummary } from "./project-todo-store.js";

export interface ProjectTodoLabels {
  t: (...args: [key: string] | [key: string, options: Record<string, string | number>]) => string;
  language: string;
}

export default function ProjectTodoDetails({
  t,
  language,
  todos,
  projectName,
  onDelete,
  onRestore,
  pendingTodoId,
  onClose,
  onApply,
}: ProjectTodoLabels &
  Readonly<{
    todos: readonly ProjectTodoRecord[];
    projectName: string;
    onDelete: (id: string) => void;
    onRestore: (id: string) => void;
    pendingTodoId: string | undefined;
    onClose: () => void;
    onApply: () => void;
  }>) {
  if (pendingTodoId !== undefined)
    return (
      <Dialog
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
        open
      >
        <DialogContent closeLabel={t("actions.close")} className="max-w-96 p-4">
          <DialogHeader>
            <DialogTitle>{t("composer.applyTodoTitle")}</DialogTitle>
            <DialogDescription>{t("composer.applyTodoDescription")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={onClose} type="button" variant="ghost">
              {t("actions.cancel")}
            </Button>
            <Button onClick={onApply} type="button">
              {t("composer.applyTodo")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  return (
    <PopoverContent
      aria-label={t("composer.todoList", { project: projectName })}
      className="w-96 max-w-[calc(100vw-2rem)] overflow-hidden p-0"
      role="dialog"
      side="top"
    >
      <div className="flex items-center justify-between gap-2 border-b border-separator px-3 py-2 text-label font-medium">
        <span className="min-w-0 break-words">
          {t("composer.todoList", { project: projectName })}
        </span>
        <PopoverClose asChild>
          <Button aria-label={t("actions.close")} size="icon-touch" type="button" variant="ghost">
            <X aria-hidden="true" />
          </Button>
        </PopoverClose>
      </div>
      <div className="max-h-72 overflow-y-auto p-1" role="list">
        {todos.map((todo) => {
          const summary = getProjectTodoSummary(
            todo,
            t("composer.attachmentCount", { count: todo.draft.attachments.length }),
          );
          return (
            <div
              className="group flex h-11 min-w-0 items-center gap-1"
              key={todo.id}
              role="listitem"
            >
              <Button
                aria-label={summary}
                size="embedded"
                className="min-w-0 flex-1 self-stretch"
                contentAlign="start"
                onClick={() => {
                  onRestore(todo.id);
                }}
                type="button"
                variant="ghost"
              >
                <span className="min-w-0 flex-1 overflow-hidden px-2 py-1">
                  <span className="block truncate text-body-small text-foreground">{summary}</span>
                  <span className="mt-px flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
                    <span className="truncate">
                      {new Date(todo.updatedAt).toLocaleString(language)}
                    </span>
                    {todo.workingDraft === undefined ? null : (
                      <span className="shrink-0 text-brand">{t("composer.todoHasChanges")}</span>
                    )}
                  </span>
                </span>
              </Button>
              <Button
                aria-label={t("composer.deleteTodo", { summary })}
                className="mr-1 shrink-0 touch-visible-action opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                onClick={() => {
                  onDelete(todo.id);
                }}
                size="icon-touch"
                type="button"
                variant="ghost"
              >
                <Trash2 aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          );
        })}
      </div>
    </PopoverContent>
  );
}
