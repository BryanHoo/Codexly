import { describe, expect, it } from "vitest";

import { createProjectTodoBinding, shouldRestoreComposerBinding } from "./project-todo-binding.js";
import { createTodoTestStore } from "./project-todo.test-support.js";

describe("composer project todo binding", () => {
  it("restores when only the storage scope changes", () => {
    expect(
      shouldRestoreComposerBinding(
        { routeScope: "project-a:task-a", storageScope: "task-a" },
        { routeScope: "project-a:task-a", storageScope: "todo-a" },
      ),
    ).toBe(true);
  });

  it("keeps a todo working copy stable across task route changes", async () => {
    const projectTodos = createTodoTestStore();
    await projectTodos.create("project-a", {
      attachments: [],
      content: [{ text: "保存版本", type: "text" }],
    });
    const taskA = createProjectTodoBinding({
      editingTodoId: "todo-a",
      projectId: "project-a",
      projectTodos,
      taskId: "task-a",
    });
    const taskB = createProjectTodoBinding({
      editingTodoId: "todo-a",
      projectId: "project-a",
      projectTodos,
      taskId: "task-b",
    });

    taskA.update(() => ({
      attachments: [],
      content: [{ text: "未保存工作副本", type: "text" }],
    }));

    expect(taskA.scope).toBe(taskB.scope);
    expect(taskB.read().content).toEqual([{ text: "未保存工作副本", type: "text" }]);
  });

  it("keeps ordinary composer drafts task-scoped", () => {
    const projectTodos = createTodoTestStore();
    const taskA = createProjectTodoBinding({
      editingTodoId: undefined,
      projectId: "project-a",
      projectTodos,
      taskId: "task-a",
    });
    const taskB = createProjectTodoBinding({
      editingTodoId: undefined,
      projectId: "project-a",
      projectTodos,
      taskId: "task-b",
    });

    taskA.update(() => ({ attachments: [], content: [{ text: "任务 A", type: "text" }] }));

    expect(taskA.scope).not.toBe(taskB.scope);
    expect(taskB.read()).toEqual({ attachments: [], content: [] });
  });
});
