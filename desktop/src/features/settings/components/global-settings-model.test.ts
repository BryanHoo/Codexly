import { expect, it } from "vitest";

import { createFallbackSettings } from "@codexly/workbench/global-settings-model";

it("uses GPT-6 Luna as the fallback commit message model", () => {
  expect(createFallbackSettings([]).defaultModel).toBe("gpt-6-luna");
});
