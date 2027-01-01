import { describe, expect, it } from "vitest";

import { router } from "../router.js";

describe("task board routes", () => {
  it("为项目、临时作用域和待办提供稳定路径", () => {
    expect(router.routesByPath["/p/$projectId/board"].fullPath).toBe("/p/$projectId/board");
    expect(router.routesByPath["/temporary/board"].fullPath).toBe("/temporary/board");
    expect(router.routesByPath["/p/$projectId/todo/$todoId"].fullPath).toBe("/p/$projectId/todo/$todoId");
  });
});
