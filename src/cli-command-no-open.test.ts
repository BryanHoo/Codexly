import { describe, expect, it } from "vitest";
import { runCli } from "./cli-command.js";
import { createHarness } from "./cli-command.test-support.js";

describe("CLI browser suppression", () => {
  it.each([{ mode: [] }, { mode: ["--lan"] }])(
    "starts without a browser with $mode",
    async ({ mode }) => {
      const harness = createHarness();
      await expect(runCli(["start", "--no-open", ...mode], harness.options)).resolves.toBe(0);
      expect(harness.dependencies.launchServer).toHaveBeenCalledOnce();
      expect(harness.dependencies.launchServer).toHaveBeenCalledWith(
        expect.objectContaining({ openBrowser: false }),
      );
    },
  );
});
