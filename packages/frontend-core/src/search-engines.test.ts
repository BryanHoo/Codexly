import { expect, it } from "vitest";
import { searchEngineFilter } from "./search-engines.js";

it("uses the enabled dependency set with a stable dual-engine query identity", () => {
  expect(searchEngineFilter(["acp-fixture"])).toBe("acp-fixture");
  expect(searchEngineFilter(["codex"])).toBe("codex");
  expect(searchEngineFilter(["acp-fixture", "codex"])).toBe(
    searchEngineFilter(["codex", "acp-fixture"]),
  );
  expect(searchEngineFilter(undefined)).toBeUndefined();
});

it("keeps every enabled ACP agent in a stable filter", () => {
  expect(searchEngineFilter(["codex", "acp-custom", "acp-fixture", "acp-custom"])).toBe(
    "acp-custom,acp-fixture,codex",
  );
  expect(searchEngineFilter(["acp-codefree-o"])).toBe("acp-codefree-o");
});
