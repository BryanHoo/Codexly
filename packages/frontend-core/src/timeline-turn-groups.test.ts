import { expect, it } from "vitest";
import {
  areTimelineTurnRowsEqual,
  canForkReply,
  describeTimelineTurnRows,
} from "./timeline-turn-groups.js";

it("分页后按原生回合定位待发消息，不刷新无关行", () => {
  const rows = (ids: string[]) => describeTimelineTurnRows(ids, "b", true, true, "继续", "start");
  const before = rows(["a", "b"]);
  const after = rows(["older", "a", "b"]);
  expect(after.map((row) => row.id)).toEqual(["older", "a", "b"]);
  expect(after[2]).toMatchObject({ pending: true, prompt: "继续", submissionStartedAt: "start" });
  const unchanged = after.filter((row) => before.some((old) => areTimelineTurnRowsEqual(old, row)));
  expect(unchanged).toEqual(before);
});

it("历史分支只使用可定位的原生回复，末尾分支允许本地消息标识", () => {
  const turn = { status: "completed" } as const;
  const local = "acp:message:assistant:local-1";
  const native = "acp:message:assistant:first";
  expect(canForkReply(turn, "codex", local, false)).toBe(false);
  expect(canForkReply(turn, "codex", native, false)).toBe(true);
  expect(canForkReply({ ...turn, forkable: true }, "acp-codefree-o", native, false)).toBe(false);
  expect(canForkReply(turn, "acp-codefree-o", local, true)).toBe(true);
  expect(canForkReply(turn, "acp-antigravity-acp", native, false)).toBe(false);
  expect(canForkReply(turn, "acp-antigravity-acp", local, true)).toBe(true);
  expect(canForkReply({ ...turn, acpBackground: true }, "codex", native, true)).toBe(false);
});
