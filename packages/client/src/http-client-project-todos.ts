import {
  BingWallpaperCatalogSchema,
  HistoryCompressionResultSchema,
  TaskActivityPageSchema,
  ProjectTodoPageSchema,
  ProjectTodoResponseSchema,
  DeleteProjectTodoResponseSchema,
  WorkbenchChangeSchema,
  type WorkbenchChange,
  type ProjectTodoDraft,
  type SaveProjectTodoRequest,
} from "@codexly/protocol";
import { Type } from "@sinclair/typebox";
import { TaskHttpClient } from "./http-client-tasks.js";
import { projectPath, type MutationOptions, type ReadOptions } from "./http-client-transport.js";
import { subscribeResourceChanges } from "./resource-change-events.js";

export class ProjectTodoHttpClient extends TaskHttpClient {
  compressHistory(options: MutationOptions = {}) {
    return this.mutation("/v1/history/compress", {}, HistoryCompressionResultSchema, options);
  }

  listWorkbenchBackgrounds(options: ReadOptions = {}) {
    return this.read("/v1/workbench-background/bing/catalog", BingWallpaperCatalogSchema, options);
  }
  getTaskActivities(options: ReadOptions = {}) {
    return this.read("/v1/tasks/activity", TaskActivityPageSchema, options);
  }
  acknowledgeTaskActivity(projectId: string, taskId: string, version: number) {
    return this.mutation(
      "/v1/tasks/activity/acknowledge",
      { projectId, taskId, version },
      Type.Object({ acknowledged: Type.Boolean() }),
      {},
    );
  }
  readonly #workbenchListeners = new Map<
    (change: WorkbenchChange) => void,
    ((code: number) => void) | undefined
  >();
  #workbenchReady = false;
  #stopWorkbench: (() => void) | undefined;
  readonly #resume = new Set<(connected: boolean) => void>();

  protected waitForWorkbenchReconnect(signal?: AbortSignal): Promise<boolean> {
    // 只等待现有订阅的下一次握手。页面离开时及时放弃核对，等待者不能延长连接生命周期。
    if (!this.#stopWorkbench || signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const cancel = () => {
        finish(false);
      };
      const timeout = setTimeout(cancel, this.requestTimeouts.readMs);
      const finish = (connected: boolean) => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", cancel);
        this.#resume.delete(finish);
        resolve(connected);
      };
      signal?.addEventListener("abort", cancel);
      this.#resume.add(finish);
    });
  }

  reconnectWorkbench() {
    if (!this.#stopWorkbench || this.#workbenchReady) return;
    this.#stopWorkbench();
    this.#stopWorkbench = undefined;
    this.#connectWorkbench();
  }

  subscribeWorkbenchChanges(
    onChange: (change: WorkbenchChange) => void,
    onDisconnect?: (code: number) => void,
  ): () => void {
    this.#workbenchListeners.set(onChange, onDisconnect);
    // 尚在握手或退避中的共享连接不能被当作在线。
    if (this.#workbenchReady)
      queueMicrotask(() => {
        if (this.#workbenchReady && this.#workbenchListeners.has(onChange))
          onChange({ type: "workbench.ready" });
      });
    this.#connectWorkbench();
    return () => {
      this.#workbenchListeners.delete(onChange);
      if (this.#workbenchListeners.size === 0) {
        this.#workbenchReady = false;
        this.#stopWorkbench?.();
        this.#stopWorkbench = undefined;
        for (const finish of this.#resume) finish(false);
      }
    };
  }

  #connectWorkbench() {
    this.#stopWorkbench ??= subscribeResourceChanges(
      this.baseUrl,
      this.webSocketFactory,
      "/v1/workbench/events",
      WorkbenchChangeSchema,
      (change) => {
        if (change.type === "workbench.ready") {
          this.#workbenchReady = true;
          for (const finish of this.#resume) finish(true);
        }
        for (const listener of this.#workbenchListeners.keys()) listener(change);
      },
      (code) => {
        this.#workbenchReady = false;
        for (const listener of this.#workbenchListeners.values()) listener?.(code);
      },
    );
  }
  // 浏览器历史记录属于不可信输入，由后端统一按当前协议校验。
  importProjectTodo(
    projectId: string,
    todoId: string,
    draft: unknown,
    options: MutationOptions = {},
  ) {
    return this.mutation(
      `${projectPath(projectId)}/todos/${encodeURIComponent(todoId)}/import?view=change`,
      draft,
      ProjectTodoResponseSchema,
      options,
    );
  }
  listProjectTodos(projectId: string, options: ReadOptions = {}) {
    return this.read(`${projectPath(projectId)}/todos`, ProjectTodoPageSchema, options);
  }
  createProjectTodo(projectId: string, draft: ProjectTodoDraft, options: MutationOptions = {}) {
    return this.mutation(
      `${projectPath(projectId)}/todos?view=change`,
      draft,
      ProjectTodoResponseSchema,
      options,
    );
  }
  saveProjectTodo(
    projectId: string,
    todoId: string,
    input: SaveProjectTodoRequest,
    options: MutationOptions = {},
  ) {
    return this.mutation(
      `${projectPath(projectId)}/todos/${encodeURIComponent(todoId)}?view=change`,
      input,
      ProjectTodoResponseSchema,
      options,
      "PUT",
    );
  }
  deleteProjectTodo(
    projectId: string,
    todoId: string,
    expectedVersion: number,
    options: MutationOptions = {},
  ) {
    return this.mutation(
      `${projectPath(projectId)}/todos/${encodeURIComponent(todoId)}?view=change`,
      { expectedVersion },
      DeleteProjectTodoResponseSchema,
      options,
      "DELETE",
    );
  }
}
