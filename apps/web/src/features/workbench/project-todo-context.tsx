import { createProjectTodoProvider } from "@codexly/ui/core/project-todo-context";
import { codexlyClient } from "../projects/project-queries.js";
import { notifyActionError } from "../notifications/action-notifications.js";
import { getSafeLocalStorage } from "../../shared/lib/browser-storage.js";
import { i18n } from "../../i18n/i18n.js";
import { createLegacyTodoImporter } from "./project-todo-import.js";
export const ProjectTodoProvider = createProjectTodoProvider(() => ({
  client: codexlyClient,
  editorStorage: getSafeLocalStorage(),
  onError: notifyActionError,
  prepareProject: createLegacyTodoImporter(codexlyClient, getSafeLocalStorage(), () => {
    notifyActionError(i18n.t("composer.todoMigrationError", { ns: "workbench" }));
  }),
}));
