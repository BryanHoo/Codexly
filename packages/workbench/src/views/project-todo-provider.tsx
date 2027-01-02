import { getServerPreferenceStorage } from "@codexly/frontend-core/device-preferences";
import { createProjectTodoProvider } from "@codexly/ui/core/project-todo-context";
import { useWorkbenchClient } from "../project-query-contracts.js";
import { notifyActionError } from "../action-notifications.js";
import { i18n } from "../i18n.js";
import { createLegacyTodoImporter } from "../project-todo-import.js";

export const ProjectTodoProvider = createProjectTodoProvider(useWorkbenchClient, (client) => {
  // 私有输入留在设备上。旧待办按原键发现，服务端确认导入后才记录迁移标志。
  const editorStorage = getServerPreferenceStorage(client.connectionId);
  if (client.connectionId) return { client, editorStorage, onError: notifyActionError };
  return {
    client,
    editorStorage,
    onError: notifyActionError,
    prepareProject: createLegacyTodoImporter(client, editorStorage, () => {
      notifyActionError(i18n.t("composer.todoMigrationError", { ns: "workbench" }));
    }),
  };
});
