import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorkbenchComposer } from "@codexly/workbench/views/workbench-composer";
import { ScheduledTasksContainer } from "@codexly/workbench/views/scheduled-tasks-container";
import "@codexly/workbench/i18n";

it("等待能力加载后统一展示计划列表，缺失旧 runtime 标记也不选择历史接口", () => {
  const render = (capabilities?: object) => {
    const context = { capabilities, projects: [], client: {} } as unknown as ComponentProps<
      typeof ScheduledTasksContainer
    >["context"];
    return renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <ScheduledTasksContainer
          Composer={WorkbenchComposer}
          context={context}
          projectId="temporary"
        />
      </QueryClientProvider>,
    );
  };
  expect(render()).not.toContain("acp-plan-workspace");
  expect(render({})).toContain("新建计划");
});
