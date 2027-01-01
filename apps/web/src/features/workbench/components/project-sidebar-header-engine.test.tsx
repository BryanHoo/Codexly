import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { ProjectSidebarHeader } from "@codexly/workbench/views/project-sidebar-header";

it("exposes global search for fixture-only and dual-engine configurations", () => {
  const render = (engines: readonly ("codex" | "acp-fixture")[]) =>
    renderToStaticMarkup(
      <SelectedEnginesContext value={engines}>
        <TooltipProvider>
          <ProjectSidebarHeader onClose={vi.fn()} onSearch={vi.fn()} />
        </TooltipProvider>
      </SelectedEnginesContext>,
    );
  expect(render(["acp-fixture"])).toContain("lucide-search");
  expect(render(["acp-fixture", "codex"])).toContain("lucide-search");
});
