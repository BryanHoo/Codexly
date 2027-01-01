import { createProjectTodoProvider } from "@codexly/ui/core/project-todo-context";
import { codexlyClient } from "../projects/project-queries.js";
import { notifyActionError } from "@codexly/workbench/action-notifications";
import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
import { i18n } from "@codexly/workbench/i18n";
import { createLegacyTodoImporter } from "./project-todo-import.js";
export const ProjectTodoProvider = createProjectTodoProvider(() => ({
  client: codexlyClient,
  editorStorage: getDevicePreferenceStorage(),
  onError: notifyActionError,
  prepareProject: createLegacyTodoImporter(codexlyClient, getDevicePreferenceStorage(), () => {
    notifyActionError(i18n.t("composer.todoMigrationError", { ns: "workbench" }));
  }),
}));
