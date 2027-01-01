import { describe, expect, it } from "vitest";

import {
  resolveInspectorVisibility,
} from "@codexly/workbench/workbench-panel-layout";

describe("resolveInspectorVisibility", () => {
  it("进入任务看板时始终隐藏右栏", () => {
    expect(resolveInspectorVisibility(true, true)).toBe(false);
    expect(resolveInspectorVisibility(true, false)).toBe(false);
    expect(resolveInspectorVisibility(false, true)).toBe(true);
  });
});
