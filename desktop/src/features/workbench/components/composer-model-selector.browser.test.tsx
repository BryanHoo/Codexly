import type { AgentModel, AgentTaskSettings } from "@/protocol/index.js";
import { useState } from "react";
import { expect, it } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import { I18nextProvider, i18n } from "@codexly/workbench/i18n";
import { ComposerModelSelector } from "@codexly/workbench/views/composer-model-selector";
import "../../../shared/styles/globals.css";

const models: readonly AgentModel[] = [
  {
    id: "model-a",
    displayName: "Model A",
    description: "",
    isDefault: true,
    inputModalities: ["text"],
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: ["low", "high"].map((id) => ({ id, description: "" })),
  },
  {
    id: "model-b",
    displayName: "Model B",
    description: "",
    isDefault: false,
    inputModalities: ["text"],
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: ["low", "medium"].map((id) => ({ id, description: "" })),
  },
];

function SelectorHarness() {
  const [settings, setSettings] = useState<AgentTaskSettings>({
    model: "model-a",
    reasoningEffort: "high",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandboxMode: "workspace-write",
  });

  return (
    <I18nextProvider i18n={i18n}>
      <ComposerModelSelector
        activeSettings={settings}
        disabled={false}
        models={models}
        modelsPending={false}
        onSettingsChange={setSettings}
        selectedModel={models.find((model) => model.id === settings.model)}
        selectedReasoningEffort={settings.reasoningEffort}
      />
    </I18nextProvider>
  );
}

it("selects model and reasoning effort from separate dropdowns", async () => {
  await i18n.changeLanguage("zh-CN");
  await using screen = await render(<SelectorHarness />);
  const modelTrigger = screen.getByRole("button", { name: "选择模型：Model A" });
  const effortTrigger = screen.getByRole("button", { name: "选择思考量：high" });
  await expect.element(modelTrigger).toBeVisible();
  await expect.element(effortTrigger).toBeVisible();

  await modelTrigger.click();
  await screen
    .getByRole("menu", { name: "选择模型" })
    .getByRole("menuitemradio", { name: "Model B" })
    .click();
  await expect.element(screen.getByRole("button", { name: "选择模型：Model B" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "选择思考量：medium" })).toBeVisible();

  await screen.getByRole("button", { name: "选择思考量：medium" }).click();
  const effortMenu = screen.getByRole("menu", { name: "选择思考量" });
  await expect
    .element(effortMenu.getByRole("menuitemradio", { name: "high" }))
    .not.toBeInTheDocument();
  await effortMenu.getByRole("menuitemradio", { name: "low" }).click();
  await expect.element(screen.getByRole("button", { name: "选择思考量：low" })).toBeVisible();
});
