import { describe, expect, it } from "vitest";

import { shouldRefreshTaskDefaults } from "@codexly/workbench/global-settings-effects";

describe("shouldRefreshTaskDefaults", () => {
  it("should ignore global fields unrelated to task defaults", () => {
    expect(
      shouldRefreshTaskDefaults([
        "defaultModel",
        "commitMessagePrompt",
        "defaultOpenAppId",
        "followUpBehavior",
        "pet",
      ]),
    ).toBe(false);
  });

  it("should refresh when a task default field changed", () => {
    expect(shouldRefreshTaskDefaults(["model"])).toBe(true);
    expect(shouldRefreshTaskDefaults(["sandboxMode"])).toBe(true);
  });
});
