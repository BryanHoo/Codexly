import { lazy, Suspense, useState } from "react";
import type { ProjectTodoLabels } from "./project-todo-details.js";
import { Button } from "./button.js";
import { Popover, PopoverTrigger } from "./popover.js";
import type { ProjectTodoRecord } from "./project-todo-store.js";
const ProjectTodoDetails = lazy(() => import("./project-todo-details.js"));

export function ProjectTodoList({
  t,
  language,
  composerHasInput,
  onDelete,
  onRestore,
  projectName,
  todos,
}: ProjectTodoLabels &
  Readonly<{
    composerHasInput: boolean;
    onDelete: (todoId: string) => void;
    onRestore: (todoId: string) => void;
    projectName: string;
    todos: readonly ProjectTodoRecord[];
  }>) {
  const [open, setOpen] = useState(false);
  const [pendingTodoId, setPendingTodoId] = useState<string>();
  if (todos.length === 0) return null;
  const restore = (todoId: string) => {
    setOpen(false);
    if (composerHasInput) setPendingTodoId(todoId);
    else onRestore(todoId);
  };
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger asChild>
        <Button
          aria-label={t("composer.todoCount", { count: todos.length })}
          className="text-caption"
          size="toolbar"
          type="button"
          variant="ghost"
        >
          {t("composer.todoCount", { count: todos.length })}
        </Button>
      </PopoverTrigger>

      {open || pendingTodoId !== undefined ? (
        <Suspense fallback={null}>
          <ProjectTodoDetails
            t={t}
            language={language}
            todos={todos}
            projectName={projectName}
            onRestore={restore}
            onDelete={onDelete}
            pendingTodoId={pendingTodoId}
            onClose={() => {
              setPendingTodoId(undefined);
            }}
            onApply={() => {
              setPendingTodoId(undefined);
              if (pendingTodoId !== undefined) onRestore(pendingTodoId);
            }}
          />
        </Suspense>
      ) : null}
    </Popover>
  );
}
