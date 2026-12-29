import { expect, it, vi } from "vitest";
import type { AgentGlobalSettings, AgentGlobalSettingsResponse } from "@codexly/protocol";
import { engineSettingsQuery, engineSettingsMutation } from "./engine-settings-query.js";

it("preserves the existing Codex settings calls", async () => {
  const response = { settings: {} as AgentGlobalSettings } satisfies AgentGlobalSettingsResponse;
  const client = {
    getGlobalSettings: vi.fn(() => Promise.resolve(response)),
    updateGlobalSettings: vi.fn(() => Promise.resolve(response)),
  };
  const signal = new AbortController().signal;
  await engineSettingsQuery(client).queryFn({ signal });
  await engineSettingsMutation(client).mutationFn(response.settings);
  expect(client.getGlobalSettings).toHaveBeenCalledWith({ signal });
  expect(client.updateGlobalSettings).toHaveBeenCalledWith(response.settings);
});
