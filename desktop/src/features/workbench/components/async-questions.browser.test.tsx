import { AgentLocaleProvider } from "@codexly/ui/agent/locale";
import { expect, test, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { TimelineItemContent } from "@codexly/workbench/views/task-timeline-items";
import { AsyncQuestions } from "@codexly/ui/core/async-questions";
import { AsyncQuestionProvider } from "@codexly/ui/core/async-question-session";
import type { AsyncQuestionGroup } from "@/protocol/index.js";
import { useState } from "react";
import { i18n } from "../../../i18n/i18n.js";
import { page } from "vitest/browser";
import "../../../shared/styles/globals.css";
import "../../../shared/styles/workbench.css";

const item = { id: "question-a", turnId:"turn", status:"pending",createdAt:"now",
  questions: [{ title: "选择范围", options: ["当前文件", "整个项目"] }] } satisfies AsyncQuestionGroup;

function Provider({children,...props}:React.ComponentProps<typeof AsyncQuestionProvider>){
 return <AgentLocaleProvider translate={(key,values)=>i18n.t(key,{...values,ns:"conversation"})}><AsyncQuestionProvider {...props}>{children}</AsyncQuestionProvider></AgentLocaleProvider>;
}

test("does not allow answering while disconnected", async () => {
  const submit = vi.fn(async () => true);
  await using screen = await render(<Provider enabled={false} submit={submit}>
    <AsyncQuestions item={item} />
  </Provider>);
  await expect.element(screen.getByRole("radio", { name: "当前文件", exact: true })).toBeDisabled();
  expect(submit).not.toHaveBeenCalled();
});

test("keeps rejected answers for retry and submits structured answers only once", async () => {
  const submit = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await using screen = await render(<Provider enabled submit={submit}>
    <AsyncQuestions item={item} />
  </Provider>);
  const send = screen.getByRole("button", { name: i18n.t("asyncQuestions.send", { ns: "conversation" }) });
  await expect.element(screen.getByRole("radio", { name: "当前文件", exact: true })).toBeChecked();
  expect(submit).not.toHaveBeenCalled();
  await screen.getByRole("textbox").fill("仅修改测试");
  await send.click();
  await expect.element(send).toBeEnabled();
  await expect.element(screen.getByRole("textbox")).toHaveValue("仅修改测试");
  await send.click();
  await expect.element(screen.getByRole("button", { name: i18n.t("asyncQuestions.sent", { ns: "conversation" }) })).toBeDisabled();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenLastCalledWith("question-a",["仅修改测试"]);
});

test("retains drafts after virtual unmount and requires every free-text answer", async () => {
  const submit = vi.fn(async () => true);
  function Harness() {
    const [visible, setVisible] = useState(true);
    return <Provider enabled submit={submit}>
      <button onClick={() => setVisible((current) => !current)}>toggle</button>
      {visible ? <AsyncQuestions item={{ ...item, questions: [
        { title: "选择范围", options: ["当前文件", "整个项目"] },
        { title: "补充要求", options: null },
      ] }} /> : null}
    </Provider>;
  }
  await using screen = await render(<Harness />);
  const send = screen.getByRole("button", { name: /发送回答|Send answers/u });
  expect(submit).not.toHaveBeenCalled();
  await screen.getByRole("radio", { name: "整个项目", exact: true }).click();
  await screen.getByRole("button", { name: /下一题|Next question/u }).click();
  await expect.element(send).toBeDisabled();
  await screen.getByRole("textbox", { name: /补充要求/u }).fill("保留测试");
  await screen.getByRole("button", { name: "toggle" }).click();
  await screen.getByRole("button", { name: "toggle" }).click();
  await expect.element(screen.getByRole("radio", { name: "整个项目", exact: true })).toBeChecked();
  await screen.getByRole("button", { name: /下一题|Next question/u }).click();
  await expect.element(screen.getByRole("textbox", { name: /补充要求/u })).toHaveValue("保留测试");
  await send.click();
  expect(submit).toHaveBeenCalledExactlyOnceWith("question-a",["整个项目","保留测试"]);
});

test("keeps long question content within a desktop timeline column", async () => {
  await using screen = await render(<div style={{ width: 480, padding: 16 }}>
    <Provider enabled submit={async () => true}>
      <AsyncQuestions item={{ ...item, questions: [
        { title: "选择接入范围", options: ["仅当前项目", "所有桌面端项目"] },
        { title: "额外约束", options: null },
        { title: "long_identifier_".repeat(24), options: null },
      ] }} />
    </Provider>
  </div>);
  await expect.element(screen.getByText("选择接入范围", { exact: true })).toBeVisible();
  const form = document.querySelector("form");
  expect(form).not.toBeNull();
  expect(form!.scrollWidth).toBeLessThanOrEqual(form!.clientWidth);
  await page.screenshot({ path: "../../../../test-results/codeagent-153-questions.png" });
});

test("keeps timeline questions read-only without duplicate form controls", async () => {
  await using screen = await render(<TimelineItemContent
    isLastTurnItem={false}
    item={{ id: "question-a", type: "message", role: "assistant", text: "fallback text",
      questions: [{ title: "选择范围", options: ["当前文件", "整个项目"] }] }}
    onOpenFileDiff={() => undefined}
    onOpenSourceFile={() => undefined}
    projectId="project-a"
    taskId="task-a"
    turnStatus="running"
  />);
  expect(document.querySelectorAll("input, textarea")).toHaveLength(0);
  await expect.element(screen.getByText("选择范围")).toBeVisible();
  await expect.element(screen.getByText("fallback text")).not.toBeInTheDocument();
});
