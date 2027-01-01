import { lazy } from "react";

// 弹窗按需加载，快捷键监听仍随侧栏挂载。
export const ProjectSidebarDialogs = lazy(() =>
  import("./project-sidebar-dialogs.js").then((module) => ({ default: module.ProjectSidebarDialogs })),
);
export const ArchivedTasksDialog = lazy(() => import("@codexly/workbench/views/archived-tasks-dialog").then(module => ({ default: module.ArchivedTasksDialog })));
export const KeyboardShortcutsDialog = lazy(() =>
  import("@codexly/workbench/views/keyboard-shortcuts-dialog").then((module) => ({ default: module.KeyboardShortcutsDialog })),
);
export const GlobalSearchDialog = lazy(() =>
  import("@codexly/workbench/views/global-search-dialog").then((module) => ({ default: module.GlobalSearchDialog })),
);
