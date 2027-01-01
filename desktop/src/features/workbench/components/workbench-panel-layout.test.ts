import { describe, expect, it } from "vitest";

import {
  resolveInspectorVisibility,
  resolveQuickOpenVisibility,
} from "@codexly/workbench/workbench-panel-layout";

describe("resolveInspectorVisibility", () => {
  it("进入任务看板时始终隐藏右栏", () => {
    expect(resolveInspectorVisibility(true, true)).toBe(false);
    expect(resolveInspectorVisibility(true, false)).toBe(false);
    expect(resolveInspectorVisibility(false, true)).toBe(true);
  });
});

describe("resolveQuickOpenVisibility", () => {
  it("进入任务看板时隐藏快捷打开", () => {
    expect(resolveQuickOpenVisibility(true)).toBe(false);
    expect(resolveQuickOpenVisibility(false)).toBe(true);
  });
});
