import { describe, expect, it, vi } from "vitest";
import type {
  AgentProviderEventListener,
  AgentProviderEventSubscriptionOptions,
} from "./agent-provider.js";
import type { LocalCatalogStore, LocalTask } from "./local-catalog.js";
import { EngineProjectRouter, type AgentExecutionAdapter } from "./engine-router.js";

describe("application task engine routing", () => {
  function setup() {
    const tasks = new Map<string, LocalTask>(
      ["codex", "claude"].map((provider) => [
        provider,
        {
          id: provider,
          provider,
          sessionId: "same-native",
          projectId: "p",
          cwd: "/project",
          title: provider,
          pinned: false,
          archived: false,
          status: "idle",
          updatedAt: 1,
        },
      ]),
    );
    const listeners = new Map<string, AgentProviderEventListener>();
    const adapter = (engine: string) => ({
      startTask: vi.fn(() => Promise.resolve({ id: `new-${engine}`, engine })),
      startTurn: vi.fn(() => Promise.resolve({ id: `${engine}-turn` })),
      readTask: vi.fn((id: string) => Promise.resolve({ id, engine })),
      readSessionConfiguration: vi.fn(() => Promise.resolve([])),
      readSessionState: vi.fn(() =>
        Promise.resolve({
          configOptions: [],
          availableCommands: [{ name: `${engine}-command`, description: "命令" }],
        }),
      ),
      setSessionConfiguration: vi.fn(() => Promise.resolve([])),
      subscribeEvents: (
        listener: AgentProviderEventListener,
        options?: AgentProviderEventSubscriptionOptions,
      ) => {
        const key = options?.includeEphemeral ? `${engine}:ephemeral` : engine;
        listeners.set(key, listener);
        return () => {
          listeners.delete(key);
        };
      },
    });
    const codex = adapter("codex"),
      claude = adapter("claude");
    const store = {
      catalog: vi.fn((operation: string, input: { id: string }) => {
        if (operation === "task.read") return Promise.resolve(tasks.get(input.id) ?? null);
        if (operation === "task.list")
          return Promise.resolve({ data: [...tasks.values()], nextCursor: null });
        throw new Error(operation);
      }),
    } as unknown as LocalCatalogStore;
    const router = new EngineProjectRouter(
      { id: "p", kind: "project", rootPath: "/project", runtimeWorkspaceRoots: ["/project"] },
      store,
      {
        codex: codex as unknown as AgentExecutionAdapter,
        claude: claude as unknown as AgentExecutionAdapter,
      },
    );
    return { router, codex, claude, tasks, listeners };
  }

  it.each(["codex", "claude"])(
    "routes configured %s prompts through its original engine without legacy options",
    async (id) => {
      const { router, codex, claude, tasks } = setup();
      const selected = id === "codex" ? codex : claude;
      const configured = vi.fn(() => Promise.resolve({ id: "configured-turn" }));
      Object.assign(selected, { startConfiguredTurn: configured });
      const input = { text: "继续", files: [], images: [], skills: [], textAttachments: [] };
      expect(await router.startConfiguredTurn(id, input)).toEqual({ id: "configured-turn" });
      expect(configured).toHaveBeenCalledExactlyOnceWith(id, input);
      expect(codex.startTurn).not.toHaveBeenCalled();
      expect(claude.startTurn).not.toHaveBeenCalled();
      const task = tasks.get(id);
      if (!task) throw new Error("Missing fixture task");
      tasks.set(id, { ...task, projectId: "foreign" });
      await expect(router.startConfiguredTurn(id, input)).rejects.toThrow();
      expect(configured).toHaveBeenCalledOnce();
    },
  );

  it("停止可以先于提交到达，且不会中断同一任务的另一条消息", async () => {
    const { router, codex } = setup();
    const configured = vi.fn(() => Promise.resolve({ id: "turn-active" }));
    const interrupt = vi.fn(() => Promise.resolve());
    Object.assign(codex, { startConfiguredTurn: configured, interruptTurn: interrupt });
    const input = { text: "继续", files: [], images: [], skills: [], textAttachments: [] };
    await router.stopSubmission("cancelled");
    await expect(
      router.startConfiguredTurn("codex", { ...input, submissionKey: "cancelled" }),
    ).rejects.toThrow("已取消");
    expect(configured).not.toHaveBeenCalled();
    await router.startConfiguredTurn("codex", { ...input, submissionKey: "active" });
    await router.stopSubmission("cancelled");
    expect(interrupt).not.toHaveBeenCalled();
    await router.stopSubmission("active");
    expect(interrupt).toHaveBeenCalledExactlyOnceWith("codex", "turn-active");
  });

  it.each(["codex", "claude"])(
    "reads %s archive state by application identity without loading the engine",
    async (id) => {
      const { router, tasks, codex, claude } = setup();
      expect(await router.isTaskArchived(id)).toBe(false);
      const task = tasks.get(id);
      if (!task) throw new Error("Missing fixture task");
      tasks.set(id, { ...task, archived: true, pinned: true });
      expect(await router.isTaskArchived(id)).toBe(true);
      tasks.set(id, { ...task, projectId: "foreign" });
      expect(await router.isTaskArchived(id)).toBeUndefined();
      tasks.delete(id);
      expect(await router.isTaskArchived(id)).toBeUndefined();
      expect(codex.readTask).not.toHaveBeenCalled();
      expect(claude.readTask).not.toHaveBeenCalled();
    },
  );

  it("selects the engine only during creation and routes reads by persisted identity", async () => {
    const { router, codex, claude } = setup();
    await router.startTask({ engine: "claude" });
    expect(claude.startTask).toHaveBeenCalledOnce();
    expect(codex.startTask).not.toHaveBeenCalled();
    await router.readTask("codex");
    await router.readTask("claude");
    expect(codex.readTask).toHaveBeenCalledWith("codex", undefined);
    expect(claude.readTask).toHaveBeenCalledWith("claude", undefined);
  });

  it("ACP 会话配置沿任务身份路由，拒绝跨项目访问", async () => {
    const { router, codex, claude, tasks } = setup();
    await router.readSessionConfiguration("claude");
    await router.setSessionConfiguration("claude", "mode", "plan");
    expect(claude.readSessionConfiguration).toHaveBeenCalledExactlyOnceWith("claude");
    expect(claude.setSessionConfiguration).toHaveBeenCalledExactlyOnceWith(
      "claude",
      "mode",
      "plan",
    );
    expect(codex.readSessionConfiguration).not.toHaveBeenCalled();
    const task = tasks.get("claude");
    if (!task) throw new Error("缺少测试任务");
    tasks.set("claude", { ...task, projectId: "foreign" });
    await expect(router.readSessionConfiguration("claude")).rejects.toThrow("project");
    expect(claude.readSessionConfiguration).toHaveBeenCalledOnce();
  });
  it("ACP命令与配置状态只读取任务绑定的引擎，跨项目不调用agent", async () => {
    const { router, codex, claude, tasks } = setup();
    expect((await router.readSessionState("claude")).availableCommands[0]?.name).toBe(
      "claude-command",
    );
    expect(claude.readSessionState).toHaveBeenCalledExactlyOnceWith("claude");
    expect(codex.readSessionState).not.toHaveBeenCalled();
    const task = tasks.get("claude");
    if (!task) throw new Error("缺少测试任务");
    tasks.set("claude", { ...task, projectId: "foreign" });
    await expect(router.readSessionState("claude")).rejects.toThrow("project");
    expect(claude.readSessionState).toHaveBeenCalledOnce();
  });

  it("routes ephemeral generation without a catalog row and hides its events from normal listeners", async () => {
    const { router, codex, listeners, tasks } = setup();
    const visible = vi.fn(),
      helper = vi.fn();
    router.subscribeEvents(visible);
    router.subscribeEvents(helper, { includeEphemeral: true });
    const task = await router.startTask({ ephemeral: true });
    expect(tasks.has(task.id)).toBe(false);
    await router.startTurn(task.id, {} as never, {} as never);
    expect(codex.startTurn).toHaveBeenCalledOnce();
    listeners.get("codex:ephemeral")?.({
      type: "task.metadata_changed",
      taskId: task.id,
      payload: {},
    });
    expect(visible).not.toHaveBeenCalled();
    expect(helper).toHaveBeenCalledOnce();
  });

  it.each(["codex", "claude"])("隐藏 %s 底层直接创建的标题生成事件，内部订阅仍可接收", (engine) => {
    const { router, listeners } = setup();
    const visible = vi.fn(),
      helper = vi.fn();
    const stopVisible = router.subscribeEvents(visible);
    const stopHelper = router.subscribeEvents(helper, { includeEphemeral: true });
    // 标题生成绕过路由创建临时任务，只有底层 Provider 知道它属于内部会话。
    const hidden = {
      type: "task.status_updated",
      taskId: "internal-title",
      payload: { status: "running" },
    } as const;
    listeners.get(`${engine}:ephemeral`)?.(hidden);
    expect(visible).not.toHaveBeenCalled();
    expect(helper).toHaveBeenCalledExactlyOnceWith({ ...hidden, provider: engine });
    visible.mockClear();
    helper.mockClear();
    const normal = { ...hidden, taskId: engine };
    listeners.get(engine)?.(normal);
    listeners.get(`${engine}:ephemeral`)?.(normal);
    expect(visible).toHaveBeenCalledExactlyOnceWith({ ...normal, provider: engine });
    expect(helper).toHaveBeenCalledExactlyOnceWith({ ...normal, provider: engine });
    stopHelper();
    expect(listeners.has(`${engine}:ephemeral`)).toBe(false);
    expect(listeners.has(engine)).toBe(true);
    stopVisible();
    expect(listeners.size).toBe(0);
  });

  it("keeps offline mixed-engine lists and rejects cross-project task access", async () => {
    const { router, tasks } = setup();
    expect((await router.listTasks()).data.map((task) => task.engine)).toEqual(["codex", "claude"]);
    const original = tasks.get("claude");
    if (!original) throw new Error("Missing fixture task");
    tasks.set("foreign", { ...original, id: "foreign", projectId: "other" });
    await expect(router.readTask("foreign")).rejects.toThrow(/project/i);
    expect(await router.readTaskMetadata("foreign")).toBeUndefined();
  });

  it("preserves event engine identities and releases both subscriptions", () => {
    const { router, listeners } = setup();
    const receive = vi.fn();
    const unsubscribe = router.subscribeEvents(receive);
    const listener = listeners.get("claude");
    if (!listener) throw new Error("Missing event listener");
    listener({
      type: "task.status_updated",
      taskId: "claude",
      payload: { status: "running" },
    });
    expect(receive).toHaveBeenCalledWith({
      type: "task.status_updated",
      taskId: "claude",
      payload: { status: "running" },
      provider: "claude",
    });
    unsubscribe();
    expect(listeners.size).toBe(0);
  });

  it("moves all listeners before invoking a replacement adapter and releases the current subscriptions", async () => {
    const h = setup();
    let current = h.claude as unknown as AgentExecutionAdapter;
    const router = new EngineProjectRouter(h.router.scope, h.router.store, {
      codex: h.codex as unknown as AgentExecutionAdapter,
      claude: () => current,
    });
    const first = vi.fn(),
      second = vi.fn();
    const unsubscribeFirst = router.subscribeEvents(first);
    const unsubscribeSecond = router.subscribeEvents(second);
    const emit = (listener: AgentProviderEventListener) => {
      listener({ type: "task.metadata_changed", taskId: "claude", payload: {} });
    };
    const listeners = new Set<AgentProviderEventListener>();
    const dispose = vi.fn();
    const subscribe = vi.fn((listener: AgentProviderEventListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        dispose();
      };
    });
    current = {
      ...current,
      subscribeEvents: subscribe,
      readTask: vi.fn(() => {
        // 同步发布也必须送达，不能等本次调用完成后才迁移订阅。
        listeners.forEach(emit);
        return Promise.resolve(undefined);
      }),
    };
    await router.readTask("claude");
    expect(subscribe).toHaveBeenCalledOnce();
    expect(h.listeners.has("claude")).toBe(false);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledWith({
      type: "task.metadata_changed",
      taskId: "claude",
      payload: {},
      provider: "claude",
    });

    unsubscribeFirst();
    await router.readTask("claude");
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
    expect(subscribe).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    unsubscribeSecond();
    expect(listeners.size).toBe(0);
    expect(h.listeners.size).toBe(0);
    expect(dispose).toHaveBeenCalledOnce();

    // 全部取消后，再订阅仍能使用当前适配器，且不会重复派发事件。
    const unsubscribeAgain = router.subscribeEvents(first);
    await router.readTask("claude");
    expect(first).toHaveBeenCalledTimes(2);
    expect(subscribe).toHaveBeenCalledTimes(2);
    unsubscribeAgain();
    expect(dispose).toHaveBeenCalledTimes(2);
  });
});
