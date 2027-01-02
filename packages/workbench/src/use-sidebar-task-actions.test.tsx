import type * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSidebarTaskActions } from "@codexly/workbench/use-sidebar-task-actions";

const task = vi.hoisted(() => ({ projectId: "project", id: "deleted", title: "待删除任务" }));
const mocks = vi.hoisted(() => ({
  client: { connectionId: undefined as string | undefined },
  dismiss: vi.fn(),
  navigate: vi.fn(),
  mutateAsync: vi.fn(),
  removeQueries: vi.fn(),
  forgetTask: vi.fn(),
  removeRuntime: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof React>()),
  useState: () => [task, vi.fn()],
}));
vi.mock("@codexly/ui/core/split-workspace", () => ({
  useSplitWorkspaceActions: () => ({ dismiss: mocks.dismiss }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ mutateAsync: mocks.mutateAsync, isPending: false }),
  useQueryClient: () => ({ removeQueries: mocks.removeQueries }),
}));
vi.mock("@codexly/workbench/views/project-context-state", () => ({
  useProjectData: () => ({ client: mocks.client }),
  useProjectActions: () => ({ forgetTask: mocks.forgetTask }),
}));
vi.mock("@codexly/workbench/project-query-options", () => ({
  taskPinMutationOptions: vi.fn(),
  taskArchiveMutationOptions: vi.fn(),
  taskRenameMutationOptions: vi.fn(),
  taskDeleteMutationOptions: vi.fn(),
}));
vi.mock("@codexly/client/runtime/use-task-runtime", () => ({
  removeRetainedTaskRuntime: mocks.removeRuntime,
}));

async function confirm(activeTaskId: string, action: "delete" | "archive" = "delete") {
  let deletion: ReturnType<typeof useSidebarTaskActions> | undefined;
  function Probe() {
    deletion = useSidebarTaskActions(task.projectId, activeTaskId);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  if (deletion === undefined) throw new Error("删除测试未挂载");
  if (action === "archive")
    await deletion.archiveTask({ ...task, pinned: false, updatedAt: "2026-07-23T00:01:00Z" });
  else await deletion.confirmTaskDeletion();
}

describe("删除任务时保留分屏工作区", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.client.connectionId = undefined;
    mocks.mutateAsync.mockResolvedValue({ taskId: task.id, tasks: [] });
  });

  it.each(["deleted", "other"])("删除 %s 路由下的分屏任务在原窗口打开新聊天", async (active) => {
    mocks.dismiss.mockReturnValue(true);
    await confirm(active);
    // 永久删除保留分屏位置，显式使用同项目的新聊天接管被删除任务。
    expect(mocks.dismiss).toHaveBeenCalledWith(
      { projectId: task.projectId, taskId: task.id },
      "new-chat",
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.removeRuntime).toHaveBeenCalledWith(task.projectId, task.id, undefined);
    expect(mocks.forgetTask).toHaveBeenCalledWith(task.projectId, task.id);
  });

  it("远端删除只释放该连接的缓存，切回同一服务器草稿", async () => {
    const id = "a1650412-4192-49ce-aa27-8a64cf61c2bd";
    mocks.client.connectionId = id;
    mocks.dismiss.mockReturnValue(false);
    await confirm(task.id);
    expect(mocks.removeRuntime).toHaveBeenCalledWith(task.projectId, task.id, id);
    expect(mocks.navigate).toHaveBeenCalledWith({
      params: { projectId: `~${id}~project` },
      to: "/p/$projectId",
    });
  });

  it("归档成功只关闭目标分屏并释放订阅", async () => {
    mocks.dismiss.mockReturnValue(true);
    await confirm(task.id, "archive");
    expect(mocks.dismiss).toHaveBeenCalledWith(
      { projectId: task.projectId, taskId: task.id },
      "close",
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.forgetTask).toHaveBeenCalledWith(task.projectId, task.id);
  });

  it("普通单窗口删除仍导航到空聊天", async () => {
    mocks.dismiss.mockReturnValue(false);
    await confirm(task.id);
    expect(mocks.navigate).toHaveBeenCalledWith({
      params: { projectId: task.projectId },
      to: "/p/$projectId",
    });
  });

  it("删除失败时保留窗口和订阅以便重试", async () => {
    mocks.mutateAsync.mockRejectedValue(new Error("删除失败"));
    await confirm(task.id);
    expect(mocks.dismiss).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.forgetTask).not.toHaveBeenCalled();
  });
});
