import { expect, test, vi } from "vitest";
import {SplitComposer} from "@codexly/ui/core/split-composer";
import { useState } from "react";
import { AgentLocaleProvider } from "@codexly/ui/agent/locale";
import { AsyncQuestionProvider } from "@codexly/ui/core/async-question-session";
import { AsyncQuestionDock } from "@codexly/ui/core/async-question-dock";
import type {AsyncQuestionGroup} from "@codexly/protocol";
import { page } from "vitest/browser";
import { render } from "../../../../tests/browser/render-component.js";
import {i18n} from "../../../i18n/i18n.js";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import "../../../shared/styles/globals.css";
import "../../../shared/styles/workbench.css";

function group(id:string,title:string):AsyncQuestionGroup{
 return {id,turnId:"turn",createdAt:"now",status:"pending",questions:[{title,options:["当前文件","整个项目"]}]};
}
const groups=[group("first","第一组"),group("second","第二组")];
function Questions({initial=groups,submit,dismiss}:{
 initial?:AsyncQuestionGroup[];
 submit:(id:string,answers:readonly string[])=>void;
 dismiss:(ids:readonly string[])=>void;
}){
 const [items,update]=useState(initial);
 return <AgentLocaleProvider translate={(key,values)=>i18n.t(key,{...values,ns:"conversation"})}>
  <AsyncQuestionProvider enabled submit={async (id,answers)=>{submit(id,answers);update(list=>list.filter(item=>item.id!==id));return true;}}>
    <AsyncQuestionDock groups={items} dismissing={false} dismiss={async ids=>{dismiss(ids);update(list=>list.filter(item=>!ids.includes(item.id)));}}/>
  </AsyncQuestionProvider>
 </AgentLocaleProvider>;
}

test("switches groups and preserves answers while collapsed, then removes accepted groups",async()=>{
 const submit=vi.fn();
 await using screen=await render(<TooltipProvider><Questions submit={submit} dismiss={vi.fn()}/></TooltipProvider>);
  await expect.element(screen.getByText("第一组", { exact: true })).toBeVisible();
  await screen.getByRole("textbox").fill("保留草稿");
  await screen.getByRole("button", { name: /下一组问题|Next questions/u }).click();
  await expect.element(screen.getByText("第二组", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: /上一组问题|Previous questions/u }).click();
  await expect.element(screen.getByRole("textbox")).toHaveValue("保留草稿");
  await screen.getByRole("button", { name: /收起问题|Collapse questions/u }).click();
  await expect.element(screen.getByRole("textbox", { includeHidden: true })).not.toBeVisible();
  await screen.getByRole("button", { name: /展开问题|Expand questions/u }).click();
  await expect.element(screen.getByRole("textbox")).toHaveValue("保留草稿");
  await screen.getByRole("button", { name: /发送回答|Send answers/u }).click();
  await expect.element(screen.getByText("第二组", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: /发送回答|Send answers/u }).click();
  await expect.element(screen.getByRole("region", { name: /待回答问题|Pending questions/u })).not.toBeInTheDocument();

 expect(submit).toHaveBeenNthCalledWith(1,"first",["保留草稿"]);
 expect(submit).toHaveBeenNthCalledWith(2,"second",["当前文件"]);
});

test("only dismisses visible pending groups and preserves uncertain deliveries",async()=>{
 const dismiss=vi.fn();
 const submit=vi.fn();
 await using screen=await render(<TooltipProvider><Questions initial={[...groups,{...group("third","第三组"),status:"answering"}]} submit={submit} dismiss={dismiss}/></TooltipProvider>);
 await screen.getByRole("button",{name:/关闭问题|Close questions/u}).click();
 expect(dismiss).toHaveBeenCalledExactlyOnceWith(["first","second"]);
 expect(submit).not.toHaveBeenCalled();
 await expect.element(screen.getByRole("button",{name:/关闭问题|Close questions/u})).toBeDisabled();
});
test.each([{ width: 1280, height: 720 }, { width: 1920, height: 1080 }])(
  "stays above the composer with matching width at $width x $height", async ({ width, height }) => {
  await page.viewport(width, height);
  const data=[{...group("first","first"), questions: Array.from({ length: 16 }, (_, index) => ({
    title: `确认事项 ${index + 1}`, options: ["当前文件", "整个项目"],
  })) }];
  await using screen = await render(<TooltipProvider>
    <div data-testid="center" style={{ display: "flex", flexDirection: "column", width: width - 560, height: height - 100 }}>
      <div data-testid="timeline" style={{ flex: 1, overflow: "auto", minHeight: 0 }}>
        <div style={{ height: 2400 }}>执行记录</div>
      </div>
      <SplitComposer label="Input" expandLabel="Expand" collapseLabel="Collapse" stopLabel="Stop"
        interruptible={false} onInterrupt={vi.fn()} footer={()=>null}
        notice={<Questions initial={data} submit={vi.fn()} dismiss={vi.fn()}/>}>
        <textarea aria-label="composer" className="mx-auto block w-full max-w-content" style={{ height: 90 }} defaultValue="未发送草稿" />
      </SplitComposer>
    </div>
  </TooltipProvider>);
  const region = screen.getByRole("region", { name: /待回答问题|Pending questions/u }).element();
  await expect.element(screen.getByText("确认事项 1", { exact: true })).toBeVisible();
  const before = region.getBoundingClientRect();
  const timeline = screen.getByTestId("timeline").element();
  const composer = screen.getByRole("textbox", { name: "composer", exact: true }).element().getBoundingClientRect();
  expect(before.width).toBe(composer.width);
  expect(before.left).toBe(composer.left);
  expect(before.top).toBeGreaterThanOrEqual(timeline.getBoundingClientRect().bottom);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  timeline.scrollTop = 1200;
  expect(region.getBoundingClientRect().top).toBe(before.top);
  expect(before.height).toBeLessThanOrEqual(Math.min(height * 0.32, 320) + 60);
  expect(screen.getByRole("textbox", { name: "composer", exact: true }).element().getBoundingClientRect().top).toBeGreaterThanOrEqual(before.bottom);
  await page.screenshot({ path: `../../../../test-results/question-dock-${width}.png` });
});
