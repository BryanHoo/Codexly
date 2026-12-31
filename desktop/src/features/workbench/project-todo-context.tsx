import { appPreferenceStorage } from "../../platform/tauri/app-storage.js";
import { createProjectTodoProvider } from "@codexly/ui/core/project-todo-context";
import { nativeClient } from "../projects/project-queries.js";
import { notifyActionError } from "../notifications/action-notifications.js";
export const ProjectTodoProvider = createProjectTodoProvider(() => ({
  client: nativeClient,
  editorStorage: appPreferenceStorage,
  editorPrefix: "codeagent:composer-draft:v1:",
  onError: notifyActionError,
}));
