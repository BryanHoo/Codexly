import { createProjectTodoProvider } from "@codexly/ui/core/project-todo-context";
import { nativeClient } from "../projects/project-queries.js";
import { notifyActionError } from "../notifications/action-notifications.js";
export const ProjectTodoProvider = createProjectTodoProvider(() => ({
  client: nativeClient,
  onError: notifyActionError,
}));
