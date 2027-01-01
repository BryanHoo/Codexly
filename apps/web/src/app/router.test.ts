import { describe, expect, it } from "vitest";
import { router } from "./router.js";

describe("工作台路由", () => {
  it.each([
    "/p/$projectId",
    "/p/$projectId/board",
    "/p/$projectId/scheduled",
    "/p/$projectId/todo/$todoId",
    "/p/$projectId/t/$taskId",
    "/temporary",
    "/temporary/board",
    "/temporary/scheduled",
    "/temporary/t/$taskId",
  ] as const)("路由 %s 共用父布局和动态入口", (path) => {
    const route = router.routesByPath[path];
    expect(route.parentRoute).toBe(router.routesByPath["/p/$projectId"].parentRoute);
    expect(route.parentRoute.options.component).toBeTypeOf("function");
    expect(route.options.component).toBeUndefined();
    expect(route.lazyFn).toBeUndefined();
  });
});
