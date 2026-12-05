import { describe, expect, it } from "vitest";
import { resolvePromptCommandTrigger } from "./prompt-trigger.js";

describe("prompt command trigger", () => {
  it("ACP 命令开始输入参数后关闭菜单，保留带空格的常用提示词搜索", () => {
    const commands = [{ name: "goal" }, { name: "review-branch" }, { name: "Check" }];
    for (const draft of [
      "/goal 完成 #目标",
      "  /review-branch feature/docs",
      "/goal\t暂停",
      "/Check #文件",
    ]) {
      expect(resolvePromptCommandTrigger(draft, draft.length, commands)).toBeNull();
    }
    expect(resolvePromptCommandTrigger("/Code Review", 12, commands)?.query).toBe("Code Review");
    expect(resolvePromptCommandTrigger("/goal", 5, commands)?.query).toBe("goal");
  });
  it.each(["/", "#"])("recognizes %s and titles including spaces at the cursor", (trigger) => {
    expect(resolvePromptCommandTrigger(trigger, 1)).toMatchObject({ start: 0, end: 1, query: "" });
    const draft = `前文 ${trigger}Code Review 后文`;
    expect(resolvePromptCommandTrigger(draft, 15)).toMatchObject({
      start: 3,
      end: 15,
      query: "Code Review",
    });
    expect(resolvePromptCommandTrigger(`说明\n${trigger}代码检查`, 8)).toMatchObject({
      start: 3,
      end: 8,
      query: "代码检查",
    });
  });

  it.each([
    "说明#检查",
    "foo/bar",
    "https://example.com/#anchor",
    "# 标题",
    "/check ",
    "#检查\n其他",
  ])("ignores ordinary text and markdown: %s", (draft) => {
    expect(resolvePromptCommandTrigger(draft, draft.length)).toBeNull();
  });

  it("uses the nearest trigger and rejects invalid cursor offsets", () => {
    expect(resolvePromptCommandTrigger("/review #检查", 11)).toMatchObject({
      start: 8,
      query: "检查",
    });
    expect(resolvePromptCommandTrigger("#检查", -1)).toBeNull();
    expect(resolvePromptCommandTrigger("#检查", 4)).toBeNull();
  });
});
