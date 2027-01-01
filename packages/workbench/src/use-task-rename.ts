import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { CodexlyClient } from "@codexly/client";
import type { AgentTask } from "@codexly/protocol";
import { createAsyncActionLock } from "@codexly/frontend-core/async-action-lock";
import { taskRenameMutationOptions } from "./project-query-options.js";

type Target = Pick<AgentTask, "id" | "projectId" | "title">;
export function useTaskRename(client: CodexlyClient) {
  // 以打开对话框时的标题为基准。订阅推送会刷新列表和标题栏，不能把旧输入悄悄变成对新标题的覆盖。
  const [target, setTarget] = useState<Target | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const lock = useRef(createAsyncActionLock());
  const rename = useMutation(taskRenameMutationOptions(client));
  const close = () => {
    setTarget(null);
    const button = trigger.current;
    if (button)
      requestAnimationFrame(() => {
        button.focus();
      });
    trigger.current = null;
  };
  return {
    open: (task: Target, button?: HTMLButtonElement) => {
      trigger.current = button ?? null;
      setTarget(task);
    },
    dialog: target && {
      taskId: target.id,
      projectId: target.projectId,
      initialTitle: target.title,
      isPending: rename.isPending,
      onClose: close,
      onRename: (title: string) => {
        void lock.current.run(async () => {
          try {
            await rename.mutateAsync({
              projectId: target.projectId,
              taskId: target.id,
              title,
              expectedTitle: target.title,
            });
            close();
          } catch {
            // 根级 MutationCache 已展示错误。冲突、断网时均保留输入，供用户核对。
          }
        });
      },
    },
  };
}
