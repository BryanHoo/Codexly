import type { SubscribeAgentEventsOptions } from "@/platform/native-client-types.js";
import type { AgentEvent, AgentTaskSnapshotResponse } from "@/protocol/index.js";
import { describe, expect, it, vi } from "vitest";
import { getSidebarActiveTasks } from "@codexly/frontend-core/sidebar-task-shortcuts";

import type { CodexlyRuntimeClient } from "../../projects/project-queries.js";
import { createProjectRuntimeManager } from "@codexly/client/runtime/project-runtime";
import { createTaskStore } from "@codexly/client/runtime/task-store";

function createSnapshot(projectId: string, taskId: string): AgentTaskSnapshotResponse {
  return {
    checkpoint: { sequence: 4, sessionId: "session-1" },
    snapshot: {
      contextUsage: null,
      goal: null,
      id: taskId,
      pendingRequests: [],
      pinned: false,
      plan: null,
      projectId,
      settings: {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        sandboxMode: "workspace-write",
      },
      status: "running",
      title: taskId,
      turns: [],
      turnsNextCursor: null,
      updatedAt: "2026-08-31T00:00:00.000Z",
    },
  };
}

it("synchronizes a generated title to the running shortcut and visible task without reading history", () => {
  let onEvent: SubscribeAgentEventsOptions["onEvent"] = () => undefined;
  const client = {
    readTask: vi.fn(async () => createSnapshot("project-1", "task-1")),
    unsubscribeTask: vi.fn<CodexlyRuntimeClient["unsubscribeTask"]>((_, taskId) => Promise.resolve({taskId,status:"unsubscribed"})),
    subscribeEvents: vi.fn((options: SubscribeAgentEventsOptions) => {
      onEvent = options.onEvent;
      return () => undefined;
    }),
  } as unknown as CodexlyRuntimeClient;
  const onTaskTitleChanged = vi.fn();
  const runtime = createProjectRuntimeManager(client, { onTaskTitleChanged });
  const store = createTaskStore({ projectId: "project-1", taskId: "task-1" });
  const detach = runtime.attachTaskStore(createSnapshot("project-1", "task-1"), store, async () => undefined);
  onEvent({ provider: "codex", sessionId: "session-1", sequence: 5, version: 2,
    timestamp: "2026-09-03T08:00:00.000Z", taskId: "task-1", type: "task.metadata_changed", payload: { title: "新的标题" } });
  expect(store.getState().snapshotMetadata?.title).toBe("新的标题");
  expect(getSidebarActiveTasks(runtime.getTaskActivity(), new Set(["project-1"])).tasks[0]?.title).toBe("新的标题");
  expect(onTaskTitleChanged).toHaveBeenCalledWith("project-1", "task-1", "新的标题");
  expect(client.readTask).not.toHaveBeenCalled();
  detach();
  runtime.dispose();
});

describe("ProjectRuntimeManager task activity restoration", () => {
  it.each(["writable", "external", "unavailable"] as const)(
    "publishes only the authoritative host write-access result (%s)",
    async (access) => {
      const engine = access === "external" ? "codex" : "acp-fixture";
      const legacy = createSnapshot("project-1", "task-1");
      const { settings: _settings, ...saved } = legacy.snapshot;
      const response: AgentTaskSnapshotResponse = {
        ...legacy,
        snapshot: { ...saved, runtime: "acp", engine, writeAccess: "checking" },
      };
      let onEvent: SubscribeAgentEventsOptions["onEvent"] = () => undefined;
      const client: CodexlyRuntimeClient = {
        readTask: vi.fn(async () => response),
        unsubscribeTask: vi.fn<CodexlyRuntimeClient["unsubscribeTask"]>((_, taskId) => Promise.resolve({taskId,status:"unsubscribed"})),
        subscribeEvents: vi.fn((options) => {
          onEvent = options.onEvent;
          return () => undefined;
        }),
      };
      const runtime = createProjectRuntimeManager(client);
      const store = createTaskStore({ projectId: "project-1", taskId: "task-1" });
      const detach = runtime.attachTaskStore(response, store, async () => response);
      try {
        expect(store.getState().snapshotMetadata?.writeAccess).toBe("checking");
        onEvent({
          provider: engine, sessionId: "session-1", sequence: 5, version: 2,
          timestamp: "2026-12-03T00:00:00.000Z", taskId: "task-1",
          type: "acp.write_access.updated", payload: { access },
        });
        expect(store.getState().snapshotMetadata?.writeAccess).toBe(access);
        expect(client.readTask).not.toHaveBeenCalled();
      } finally {
        detach();
        runtime.dispose();
      }
    },
  );

  it("reconnects after synchronous replay reports an evicted event", async () => {
    const cleanup = vi.fn();
    const subscribeEvents = vi.fn((options: SubscribeAgentEventsOptions) => {
      if (options.afterSequence === 4) {
        options.onResyncRequired({
          latestSequence: 5,
          reason: "event_retention_exceeded",
          sessionId: "session-1",
          type: "resync.required",
          version: 3,
        });
      }
      return cleanup;
    });
    const client = {
      readTask: vi.fn(async () => ({
        ...createSnapshot("project-1", "task-1"),
        checkpoint: { sequence: 5, sessionId: "session-1" },
      })),
      subscribeEvents,
    } as unknown as CodexlyRuntimeClient;
    const runtime = createProjectRuntimeManager(client);
    try {
      runtime.observeSnapshot(createSnapshot("project-1", "task-1"));
      await vi.waitFor(() => expect(subscribeEvents).toHaveBeenCalledTimes(2));
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(subscribeEvents).toHaveBeenLastCalledWith(expect.objectContaining({ afterSequence: 5 }));
    } finally {
      runtime.dispose();
    }
  });

  it("reports task recency as soon as a turn starts", () => {
    let onEvent: SubscribeAgentEventsOptions["onEvent"] = () => undefined;
    const onTaskMetadataChanged = vi.fn();
    const client = {
      readTask: vi.fn(async (projectId: string, taskId: string) =>
        createSnapshot(projectId, taskId),
      ),
      unsubscribeTask: vi.fn<CodexlyRuntimeClient["unsubscribeTask"]>((_, taskId) => Promise.resolve({taskId,status:"unsubscribed"})),
      subscribeEvents: vi.fn((options: SubscribeAgentEventsOptions) => {
        onEvent = options.onEvent;
        return () => undefined;
      }),
    } as unknown as CodexlyRuntimeClient;
    const runtime = createProjectRuntimeManager(client, { onTaskMetadataChanged });
    runtime.observeSnapshot(createSnapshot("project-1", "task-1"));
    const event: AgentEvent = {
      payload: {
        turn: {
          completedAt: null,
          error: null,
          id: "turn-1",
          items: [],
          startedAt: "2026-09-03T08:00:00.000Z",
          status: "running",
        },
      },
      provider: "codex",
      sequence: 5,
      sessionId: "session-1",
      taskId: "task-1",
      timestamp: "2026-09-03T08:00:00.000Z",
      turnId: "turn-1",
      type: "turn.started",
      version: 2,
    };

    onEvent(event);

    expect(onTaskMetadataChanged).toHaveBeenCalledWith(
      "project-1",
      "task-1",
      "turn_started",
      event.timestamp,
    );
    runtime.dispose();
  });
});
