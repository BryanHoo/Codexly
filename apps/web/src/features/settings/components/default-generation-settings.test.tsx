import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { DefaultGenerationSettings } from "@codexly/ui/core/default-generation-settings";
import { SelectedEnginesContext } from "@codexly/ui/core/engine-selection";
import type { AgentEngine } from "@codexly/protocol";

function render(engines: readonly AgentEngine[]) {
  return renderToStaticMarkup(
    <SelectedEnginesContext value={engines}>
      <DefaultGenerationSettings
        settings={{ defaultAgent: "codex", defaultModel: "gpt-6-luna" }}
        language="zh-CN"
        getModels={vi.fn()}
        onChange={vi.fn()}
      />
    </SelectedEnginesContext>,
  );
}

it("shows the agent selector only when both agents are enabled", () => {
  expect(render(["codex", "acp-fixture"])).toContain('aria-label="默认 Agent"');
  for (const engine of ["codex", "acp-fixture"] as const) {
    const html = render([engine]);
    expect(html).not.toContain('aria-label="默认 Agent"');
    expect(html).toContain('aria-label="默认模型"');
    expect(html).toContain("gpt-6-luna");
    expect(html.match(/data-slot="select-trigger"/g)).toHaveLength(1);
  }
});

it("uses shared select triggers for both generation settings", () => {
  const html = render(["codex", "acp-fixture"]);
  expect(html.match(/data-slot="select-trigger"/g)).toHaveLength(2);
  expect(html.match(/role="combobox"/g)).toHaveLength(2);
  expect(html).toContain('aria-label="默认 Agent"');
  expect(html).toContain('aria-label="默认模型"');
});
