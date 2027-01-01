import { WorkbenchClientContext } from "@codexly/workbench/views/project-context-state";
import { configureProjectFileWindow } from "@codexly/workbench/project-file-popup";
import { projectFileWindow } from "../platform/tauri/project-file-popup.js";
import { nativeClient } from "../features/projects/project-query-contracts.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";

import { i18n, I18nextProvider } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../shared/components/core/tooltip.js";
import { router } from "./router.js";

// 文件窗口不挂载项目目录与任务订阅，仅为预览注入按窗口授权的连接。
configureProjectFileWindow(projectFileWindow);
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 30_000 } },
});

export function ProjectFileWindowApplication() {
  return (
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>
        <QueryClientProvider client={queryClient}>
          <WorkbenchClientContext value={nativeClient}>
            <RouterProvider router={router} />
          </WorkbenchClientContext>
        </QueryClientProvider>
      </TooltipProvider>
    </I18nextProvider>
  );
}
