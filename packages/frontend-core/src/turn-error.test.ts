import { expect, it } from "vitest";
import { rootTimelineItems } from "./timeline-items.js";
import { describeTurnFailure } from "./turn-error.js";
import { turnError as en } from "./locales/en/turn-error.js";
import { turnError as zh } from "./locales/zh-CN/turn-error.js";

const disconnect = "stream disconnected before completion: error sending request";
const legacy = "Agent 回合未能完整执行";

it.each([
  [disconnect, "disconnected"],
  ["HTTP 429: insufficient_quota", "quota"],
  ["unexpected status 429 Too Many Requests", "rateLimit"],
  ["Authentication required", "auth"],
  ["HTTP 403", "permission"],
  ["Request timed out", "timeout"],
  ["Your input exceeds the context window of this model.", "context"],
  ["model_not_found", "model"],
  ["CodeFree O 返回 HTTP 503", "unavailable"],
  ["Connection terminated", "agentDisconnected"],
  ["CodeFree O 服务连接失败", "connection"],
  ["process exited on line 429", "other"],
])("保留原始原因并为 %s 匹配中英文提示", (reason, expected) => {
  const { kind, detail } = describeTurnFailure(reason);
  expect(kind).toBe(expected);
  expect(detail).toBe(reason);
  expect(zh[kind]).toBeTruthy();
  expect(en[kind]).toBeTruthy();
});

it("旧错误只从明确的独立诊断行恢复原因，具体错误优先于助手消息", () => {
  expect(describeTurnFailure("Internal error", disconnect + "\n\n")).toMatchObject({
    kind: "disconnected",
    detail: disconnect,
    fromMessage: true,
  });
  expect(describeTurnFailure(legacy, "日志里出现了 " + disconnect)).toMatchObject({
    kind: "noReason",
    detail: "",
    fromMessage: false,
  });
  expect(describeTurnFailure("HTTP 401", disconnect)).toMatchObject({
    kind: "auth",
    detail: "HTTP 401",
    fromMessage: false,
  });
  expect(describeTurnFailure("未能完整读取智能体的回复").kind).toBe("readFailed");
});

it("只合并失败回合里重复的纯文本助手消息，保留用户输入、附件及正常回复", () => {
  function timeline(role: string, error: string | null, attachments?: string[]) {
    const item = { id: "last", type: "message", role, ...(attachments ? { attachments } : {}) };
    const stores = new Map([
      ["last", { peek: () => item, read: () => ({ ...item, text: disconnect }) }],
    ]);
    return rootTimelineItems(["last"], stores, undefined, error);
  }
  expect(timeline("user", legacy)).toMatchObject({
    itemKeys: ["last"],
    failure: { kind: "noReason" },
  });
  expect(timeline("assistant", legacy, ["file"]).itemKeys).toEqual(["last"]);
  expect(timeline("assistant", null)).toEqual({ itemKeys: ["last"], failure: null });
  expect(timeline("assistant", disconnect)).toMatchObject({
    itemKeys: [],
    failure: { detail: disconnect },
  });
});
