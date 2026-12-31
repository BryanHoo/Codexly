import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AgentTaskSettings } from "@codexly/protocol";
import type { CodexlyClient } from "../http-client.js";
import type { TaskStore } from "./task-store.js";

export function taskSettingsMutationOptions(
  projectId: string,
  taskId: string,
  client: Pick<CodexlyClient, "updateTaskSettingsAndDefaults">,
) {
  return {
    mutationFn: ({ settings, fastMode }: { settings: AgentTaskSettings; fastMode: boolean }) =>
      client.updateTaskSettingsAndDefaults(projectId, taskId, { settings, fastMode }),
    mutationKey: ["projects", projectId, "tasks", taskId, "settings-and-defaults"] as const,
    meta: { actionNotification: { successMessage: false } },
    // 快速连续切换时按选择顺序提交，成功回调只更新原始任务的视图。
    scope: { id: "task-settings:" + projectId + ":" + taskId },
  };
}
export function useTaskSettings(
  projectId: string,
  taskId: string,
  client: Pick<CodexlyClient, "updateTaskSettingsAndDefaults">,
  store: TaskStore | undefined,
) {
  const queryClient = useQueryClient();
  return useMutation({
    ...taskSettingsMutationOptions(projectId, taskId, client),
    onMutate: () => ({ store }),
    onSuccess(response, _input, context) {
      context.store?.getState().setTaskSettings(response.settings);
      queryClient.setQueryData(["projects", projectId, "defaults"], {
        settings: response.defaults,
      });
    },
  });
}
