import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { StartAgentTaskRequestSchema } from "./agent-actions.js";
import { AgentTaskBaseSchema } from "./task-common.js";
import { LegacyAgentTaskSnapshotSchema } from "./agent-runtime.js";
import { PendingRequestSchema, ResolvePendingRequestRequestSchema } from "./pending-request.js";
import { agentEngineName } from "./agent-engine.js";

describe("conversation engine identity", () => {
  it("Agent 显示名称省略 ACP 后缀并保留名称中的连字符", () => {
    expect(agentEngineName("acp-antigravity-acp")).toBe("antigravity");
    expect(agentEngineName("acp-codefree-o")).toBe("codefree-o");
    expect(agentEngineName("acp-custom-acp-tools")).toBe("custom-acp-tools");
    expect(agentEngineName("codex")).toBe("Codex");
  });

  it("accepts generic tool approvals", () => {
    const identity = { itemId: "tool", projectId: "p", taskId: "t", turnId: "turn" };
    const pending = {
      ...identity,
      requestId: "r",
      createdAt: "2026-10-16T00:00:00Z",
      expiresAt: null,
      status: "pending",
      type: "tool_approval",
      toolName: "Read",
      input: { file_path: "/tmp/example" },
      reason: "Outside workspace",
      availableDecisions: ["allow", "deny"],
    };
    expect(Value.Check(PendingRequestSchema, pending)).toBe(true);
    expect(
      Value.Check(ResolvePendingRequestRequestSchema, {
        ...identity,
        type: "tool_approval",
        resolution: { decision: "allow" },
      }),
    ).toBe(true);
  });
  it("accepts an explicit engine only at task creation and keeps old clients compatible", () => {
    expect(Value.Check(StartAgentTaskRequestSchema, {})).toBe(true);
    expect(Value.Check(StartAgentTaskRequestSchema, { engine: "codex" })).toBe(true);
    expect(Value.Check(StartAgentTaskRequestSchema, { engine: "acp-fixture" })).toBe(true);
    expect(Value.Check(StartAgentTaskRequestSchema, { engine: "unknown" })).toBe(false);
  });

  it("carries the same optional engine identity in task lists and snapshots", () => {
    expect(AgentTaskBaseSchema.properties).toHaveProperty("engine");
    expect(LegacyAgentTaskSnapshotSchema.properties.engine).toBe(
      AgentTaskBaseSchema.properties.engine,
    );
    expect(AgentTaskBaseSchema.required).not.toContain("engine");
  });
});
