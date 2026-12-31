import { describe, expect, it } from "vitest";
import { resolveWorkbenchTaskRoot } from "./workbench-task-root.js";

const primary = { id: "primary", path: "/workspace/source" };
const secondary = { id: "secondary", path: "/workspace/other" };
const base = {
  projectRoots: [primary, secondary],
  selectedRoot: secondary,
  taskId: "task-1",
  taskKnown: true,
  metadataTaskId: "task-1",
  reportedWorkspacePath: undefined,
  temporary: false,
};

describe("resolveWorkbenchTaskRoot", () => {
  it("locks file and Git views to the task worktree", () => {
    expect(
      resolveWorkbenchTaskRoot({
        ...base,
        reportedWorkspacePath: "/workspace/source-feature",
      }),
    ).toEqual({
      activeRootId: "worktree:task-1",
      projectRoots: [{ id: "worktree:task-1", path: "/workspace/source-feature" }],
      selectedRootPath: "/workspace/source-feature",
    });
  });

  it("does not use a project root while an unknown task loads", () => {
    expect(
      resolveWorkbenchTaskRoot({
        ...base,
        metadataTaskId: undefined,
        taskKnown: false,
      }).selectedRootPath,
    ).toBeUndefined();
    expect(
      resolveWorkbenchTaskRoot({
        ...base,
        reportedWorkspacePath: primary.path,
      }).selectedRootPath,
    ).toBe(secondary.path);
  });
});

it("isolates worktree terminal scopes and restores their directory", () => {
  const root = { id: "root", path: "/repo" };
  const input = {
    projectRoots: [root],
    selectedRoot: root,
    taskId: "task-a",
    taskKnown: false,
    metadataTaskId: "task-a",
    reportedWorkspacePath: "/repo-topic",
    temporary: false,
  };
  expect(resolveWorkbenchTaskRoot(input)).toEqual({
    activeRootId: "worktree:task-a",
    projectRoots: [{ id: "worktree:task-a", path: "/repo-topic" }],
    selectedRootPath: "/repo-topic",
  });
  expect(
    resolveWorkbenchTaskRoot({ ...input, taskId: "task-b", metadataTaskId: "task-b" }).activeRootId,
  ).toBe("worktree:task-b");
  expect(
    resolveWorkbenchTaskRoot({ ...input, metadataTaskId: undefined }).selectedRootPath,
  ).toBeUndefined();
});
