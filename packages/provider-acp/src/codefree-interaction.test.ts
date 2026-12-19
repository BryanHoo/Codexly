import { mapMcpElicitationFormFields } from "@codexly/core";
import { expect, it, vi } from "vitest";
import { answerCodefreeQuestion } from "../../codefree-o-acp/src/codefree-interaction.js";

it("保留 CodeFree O 单选、多选和自定义答案，并按原顺序回传", async () => {
  const json = vi.fn().mockResolvedValue({});
  const request = vi
    .fn<(_method: unknown, params: { requestedSchema: unknown }) => Promise<unknown>>()
    .mockResolvedValue({
      action: "accept",
      content: {
        question_0: "跳过关联",
        question_1: ["源码", "测试"],
        question_1_note: "文档",
        question_2_note: "稍后完成",
      },
    });
  await answerCodefreeQuestion(
    { json } as never,
    "/work",
    { request } as never,
    "session",
    "question",
    [
      {
        header: "工作项",
        question: "是否继续关联工作项？",
        options: [{ label: "跳过关联", description: "直接提交" }],
        custom: false,
      },
      {
        header: "范围",
        question: "检查哪些内容？",
        options: [
          { label: "源码", description: "检查实现" },
          { label: "测试", description: "检查用例" },
        ],
        multiple: true,
      },
      {
        header: "时间",
        question: "何时完成？",
        options: [{ label: "现在", description: "立即完成" }],
      },
    ],
    new AbortController().signal,
  );
  const schema = request.mock.calls[0]?.[1]?.requestedSchema;
  expect(mapMcpElicitationFormFields(schema)).toMatchObject([
    {
      id: "question_0",
      type: "select",
      title: "是否继续关联工作项？",
      options: [{ label: "跳过关联", description: "直接提交", value: "跳过关联" }],
    },
    { id: "question_1", type: "multi_select" },
    { id: "question_1_note", type: "string", required: false },
    { id: "question_2", type: "select" },
    { id: "question_2_note", type: "string", required: false },
  ]);
  expect(json).toHaveBeenCalledWith(
    "/question/question/reply",
    "/work",
    { answers: [["跳过关联"], ["源码", "测试", "文档"], ["稍后完成"]] },
    expect.any(AbortSignal),
  );
});
