import { expect, it } from "vitest";
import { resolveProjectDefaults } from "./server-runtime.js";
it("accepts models without reasoning metadata without inventing effort levels", () => {
  expect(
    resolveProjectDefaults(
      [
        {
          id: "sonnet",
          displayName: "Sonnet",
          description: "",
          defaultReasoningEffort: "",
          supportedReasoningEfforts: [],
          isDefault: true,
        },
      ],
      { sandboxMode: "workspace-write", model: "sonnet", reasoningEffort: "" },
    ),
  ).toMatchObject({ model: "sonnet", reasoningEffort: "" });
});
