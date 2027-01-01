import type { AgentEvent, AgentItem, AgentTurn } from "@codexly/protocol";
import { createResponse, eventEnvelope } from "./task-store.test-support.js";
import { describe, expect, it } from "vitest";

import {
  AgentEventBuffer,
  mergeSubmittedPromptIntoSnapshot,
} from "@codexly/client/runtime/task-runtime";

const snapshot = createResponse({ turns: [] }).snapshot;

function delta(sequence: number, value: string, itemId = "message-1"): AgentEvent {
  return {
    ...eventEnvelope(sequence),
    itemId,
    payload: { delta: value },
    turnId: "turn-1",
    type: "message.delta",
  };
}

describe("submitted prompt merge", () => {
  const turn: AgentTurn = {
    id: "turn-1",
    status: "running",
    items: [],
    startedAt: snapshot.updatedAt,
    completedAt: null,
    error: null,
  };
  const user = { id: "native", role: "user", type: "message", text: "" } as const;
  const skills = [
    { id: "skill-1", name: "superwork:init" },
    { id: "skill-2", name: "documentation-writer" },
  ];
  const input = { attachments: [], skills, text: "检查输入框交互" };

  it("保留技能占位，只去除与结构化技能对应的开头引用", () => {
    const names = skills.map(({ name }) => ({ name }));
    const merged = mergeSubmittedPromptIntoSnapshot({ ...snapshot, turns: [turn] }, turn, input);
    expect(merged.turns[0]?.items).toEqual([
      { ...user, id: "submitted-user-turn-1", skills: names, text: input.text },
    ]);
    for (const prefix of [
      "$superwork:init",
      " $documentation-writer $superwork:init",
      "$superwork:init $superwork:init",
    ]) {
      for (const body of ["", input.text, "$other 原文"]) {
        const item = { ...user, skills: names, text: prefix + " " + body };
        const submitted = { ...turn, items: [item] };
        const prompt = { ...input, text: body };
        const result = mergeSubmittedPromptIntoSnapshot(
          { ...snapshot, turns: [submitted] },
          submitted,
          prompt,
        );
        expect(result.turns[0]?.items).toEqual([{ ...item, text: body }]);
        expect(mergeSubmittedPromptIntoSnapshot(result, submitted, prompt)).toBe(result);
      }
    }
  });

  it("快照与回执按任意先后顺序到达，首次合并即保留附件和权威身份，重复合并不变", () => {
    const local = {
      id: "pasted",
      kind: "text",
      mediaType: "text/plain",
      name: "Pasted text.txt",
      size: 1001,
    } as const;
    const image = {
      id: "history-image-1",
      kind: "image",
      mediaType: "image/png",
      name: "diagram.png",
      size: 68,
    } as const;
    const prompt = {
      attachments: [{ id: local.id }],
      messageAttachments: [local],
      skills: [],
      text: "",
    };
    const placeholder = { ...user, text: "x".repeat(1001) };
    const authoritative = { ...user, attachments: [image] };
    const variants: AgentItem[][] = [[], [placeholder], [authoritative]];
    for (const current of [undefined, ...variants]) {
      for (const items of variants) {
        const before = { ...snapshot, turns: current ? [{ ...turn, items: current }] : [] };
        const submitted = { ...turn, items };
        const result = mergeSubmittedPromptIntoSnapshot(before, submitted, prompt);
        const selected = current?.[0] ?? items[0];
        expect(result.turns[0]?.items).toEqual([
          current?.[0] === authoritative || items[0] === authoritative
            ? authoritative
            : { ...user, id: selected?.id ?? "submitted-user-turn-1", attachments: [local] },
        ]);
        expect(mergeSubmittedPromptIntoSnapshot(result, submitted, prompt)).toBe(result);
      }
    }
  });
});

describe("AgentEventBuffer", () => {
  it("merges only adjacent deltas with the same item key", () => {
    const buffer = new AgentEventBuffer();

    buffer.push(delta(1, "流"));
    buffer.push(delta(2, "式"));
    buffer.push(delta(3, "旁路", "message-2"));
    buffer.push(delta(4, "更新"));

    expect(buffer.drain()).toMatchObject([
      { payload: { delta: "流式" }, sequence: 2 },
      { itemId: "message-2", payload: { delta: "旁路" }, sequence: 3 },
      { payload: { delta: "更新" }, sequence: 4 },
    ]);
  });

  it("flushes only deltas earlier than a terminal sequence", () => {
    const buffer = new AgentEventBuffer();
    buffer.push(delta(1, "一"));
    buffer.push(delta(3, "三", "message-2"));

    expect(buffer.flushThrough(3)).toMatchObject([{ sequence: 1 }]);
    expect(buffer.drain()).toMatchObject([{ sequence: 3 }]);
  });

  it("按 UTF-8 字节限制合并，冲刷后完整归还预算", () => {
    for (const value of ["a", "你", "🌏", "流式".repeat(40)]) {
      const bytes = new TextEncoder().encode(value).byteLength;
      for (const remaining of [-1, 0, 1]) {
        const buffer = new AgentEventBuffer({ maxBytes: bytes * 2 + remaining });
        expect(buffer.push(delta(1, value))).toBe(true);
        expect(buffer.push(delta(2, value))).toBe(remaining >= 0);
        expect(buffer.drain()).toEqual(remaining < 0 ? [] : [delta(2, value + value)]);
        expect(buffer.push(delta(3, value))).toBe(true);
      }
    }
  });

  it("drops buffered deltas after bounded capacity is exceeded", () => {
    const buffer = new AgentEventBuffer({ maxBytes: 4, maxEvents: 2 });

    expect(buffer.push(delta(1, "1234"))).toBe(true);
    expect(buffer.push(delta(2, "5", "message-2"))).toBe(false);
    expect(buffer.drain()).toEqual([]);
  });
});
