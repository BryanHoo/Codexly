import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { I18nextProvider, i18n } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import type { ProjectTodoRecord } from "@codexly/ui/core/project-todo-store";
import { ProjectTodoList } from "@codexly/ui/core/project-todo-controls";

const todos: readonly ProjectTodoRecord[] = [
  {
    createdAt: 1_000,
    draft: { attachments: [], content: [{ text: "修复登录状态恢复", type: "text" }] },
    id: "todo-a",
    projectId: "codexly",
    version: 1,
    updatedAt: 2_000,
    workingDraft: { attachments: [], content: [{ text: "尚未保存的修改", type: "text" }] },
  },
];

describe("project todo controls", () => {
  it("renders a compact accessible todo entry point", async () => {
    await i18n.changeLanguage("zh-CN");
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <ProjectTodoList
            t={i18n.getFixedT(null, "workbench")}
            language={i18n.language}
            composerHasInput={false}
            onDelete={vi.fn()}
            onRestore={vi.fn()}
            projectName="Codexly"
            todos={todos}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );

    expect(markup).toContain('aria-label="待办 1"');
    expect(markup).toContain("待办 1");
  });
});
