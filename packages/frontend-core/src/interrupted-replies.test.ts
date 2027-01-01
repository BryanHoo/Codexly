import { expect, test } from "vitest";
import { restoreLegacyInterruptedReplies } from "./interrupted-replies.js";

const message = (text: string) => ({
  id: "answer",
  type: "message",
  role: "assistant",
  phase: "final_answer",
  text,
});
const turn = (items = [message("已生成的部分结果")]) => ({
  id: "turn",
  status: "interrupted",
  items,
});
const identity = { projectId: "project", taskId: "task" };
function restore(
  turns: ReturnType<typeof turn>[],
  raw = JSON.stringify([message("已生成的部分结果")]),
) {
  return restoreLegacyInterruptedReplies(
    identity,
    {
      getItem: (key) =>
        key === 'codeagent.interrupted-reply.v1:["project","task","turn"]' ? raw : null,
    },
    turns,
  );
}

test("旧版中断正文可以补齐空历史，重复读取不重复消息", () => {
  const restored = restore([turn([message("")])]);
  expect(restored[0]?.items).toEqual([message("已生成的部分结果")]);
  expect(restore(restored)).toEqual(restored);
  expect(restore([turn([])])[0]?.items).toEqual([message("已生成的部分结果")]);
});

test("其他回合、正常完成和已保存的非空正文不被旧版记录覆盖", () => {
  expect(restore([{ ...turn([]), id: "other" }])[0]?.items).toEqual([]);
  expect(restore([{ ...turn([]), status: "completed" }])[0]?.items).toEqual([]);
  expect(restore([turn([message("已生成的部分结果以及更多")])])[0]?.items[0]?.text).toBe(
    "已生成的部分结果以及更多",
  );
});

test("损坏的旧记录不阻断历史读取", () => {
  expect(restore([turn([])], "invalid")[0]).toEqual(turn([]));
  const saved = [{ ...message("已恢复"), attachments: [{ path: "unexpected" }] }];
  expect(restore([turn([])], JSON.stringify(saved))[0]?.items).toEqual([message("已恢复")]);
});
