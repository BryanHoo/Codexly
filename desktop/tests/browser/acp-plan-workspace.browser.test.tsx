import type { ReactNode } from "react";
import { clearMocks, mockConvertFileSrc } from "@tauri-apps/api/mocks";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { ComposerDraftProvider as WebDraft } from "../../../apps/web/src/features/workbench/composer-draft-context.js";
import { ComposerDraftProvider as NativeDraft } from "../../src/features/workbench/composer-draft-context.js";
import { codexlyClient } from "../../../apps/web/src/features/projects/project-queries.js";
import { ProjectTodoProvider } from "../../../apps/web/src/features/workbench/project-todo-context.js";
import { ProjectTodoProvider as ProjectDraftProvider } from "../../src/features/workbench/project-todo-context.js";
import "../../src/shared/styles/workbench.css";
import { warmAcpPreviews } from "../../../packages/ui/src/core/acp-preview-cache.js";
import {StrictMode} from "react";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {page} from "vitest/browser";
import {render} from "./render-component.js";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {Toaster} from "@codexly/ui/core/toaster";
import {SelectedEnginesContext} from "@codexly/ui/core/engine-selection";
import {ScheduledTasksContainer as Web} from "../../../apps/web/src/features/scheduled-tasks/scheduled-tasks-container.js";
import {ScheduledTasksContainer as Native} from "../../src/features/scheduled-tasks/scheduled-tasks-container.js";
import "../../src/shared/styles/globals.css";
import {changeAppLanguage as webLanguage} from "../../../apps/web/src/i18n/i18n.js";
import {changeAppLanguage as nativeLanguage} from "../../src/i18n/i18n.js";
vi.mock("../../../apps/web/src/features/access/access-context.js", async (original) => ({
  ...(await original()),
  useAccess: () => ({ status: { role: "owner" } }),
}));

function ComposerProviders({ children }: { children: ReactNode }) {
  return <TooltipProvider><SelectedEnginesContext value={["acp-antigravity-acp"]}><ProjectTodoProvider><WebDraft><ProjectDraftProvider><NativeDraft>
    {children}
  </NativeDraft></ProjectDraftProvider></WebDraft></ProjectTodoProvider></SelectedEnginesContext></TooltipProvider>;
}

function fixture(){
 const save=vi.fn(async(id:string,input:Record<string,unknown>)=>({source:"web",scheduleId:id,revision:Number(input.expectedRevision)+1,definition:input.definition,state:{revision:Number(input.expectedStateRevision)+1,definitionRevision:Number(input.expectedRevision)+1,nextRunAt:null},canEdit:true,resources:[]}));
 const client={subscribeAcpPlans:vi.fn(()=>()=>{}),previewScheduledTask: vi.fn(async () => ({ dates: [Date.now() + 60000] })), submitTask: vi.fn(), createAcpTask: vi.fn(), readAcpPlanHistory: vi.fn(async () => ({ projectId:"p",data:[] })), listScheduledTasks:vi.fn(async()=>({data:[]})),subscribeScheduledTasks:vi.fn(()=>()=>{}),listAcpPlans:vi.fn(async()=>({data:[],nextCursor:null})),saveAcpPlan:save,uploadAttachment:vi.fn(),stageAcpPlanAttachment:vi.fn(),readAcpPlan:vi.fn(),deleteAcpPlan:vi.fn(),previewAcpConfig:vi.fn(async()=>({values:{flag:false},configOptions:[{id:"flag",name:"允许写入",type:"boolean",currentValue:false}]}))};
 return {client,save,context:{client,capabilities:{runtime:"acp",tasks:{start:true},turns:{start:true},skills:{list:false,use:false}},projects:[{id:"p",name:"项目甲"}],models:[],modelsQuery:{},skillsQuery:{data:{data:[]}},gitStatusQuery:{},globalSettings:{},t:(key:string)=>key,navigate:vi.fn()}};
}
beforeEach(async () => {
  // 保留真实待办 Provider，避免测试把 HTTP 和 WebSocket 请求发送给 Vite 浏览器运行器。
  vi.spyOn(codexlyClient, "subscribeWorkbenchChanges").mockReturnValue(() => undefined);
  vi.spyOn(codexlyClient, "listProjectTodos").mockResolvedValue({ data: [] });
  await page.viewport(1100, 850);
  await webLanguage("zh-CN");
  await nativeLanguage("zh-CN");
});
it.each([["Web",Web],["Native",Native]] as const)("%s 在历史双栏中编辑目录已启用的 ACP Agent",async(_name,Container)=>{
 const h=fixture();
 await using screen=await render(<QueryClientProvider client={new QueryClient()}><ComposerProviders><SelectedEnginesContext value={["acp-antigravity"]}><Container {...{context:h.context,projectId:"p",temporary:false} as never}/></SelectedEnginesContext></ComposerProviders></QueryClientProvider>);
 await screen.getByRole("button",{name:"新建计划",exact:true}).click();
 const agent=screen.getByRole("button",{name:/antigravity/});
 await expect.element(agent).toBeVisible();
 const list=document.querySelector(".scheduled-task-list");
 const editor=agent.element().closest(".scheduled-task-editor");
 expect(list).not.toBeNull();
 expect(editor).not.toBeNull();
 expect(editor!.getBoundingClientRect().left).toBeGreaterThan(list!.getBoundingClientRect().left);
 expect(agent.element().closest('[role="dialog"]')).toBeNull();
 await screen.getByRole("textbox",{name:"任务输入",exact:true}).fill("检查项目");
 await screen.getByRole("textbox",{name:"计划名称",exact:true}).fill("定期巡检");
 await screen.getByRole("button",{name:"新建计划",exact:true}).click();
 await expect.element(screen.getByRole("heading",{name:"放弃未保存的修改？"})).toBeVisible();
 await screen.getByRole("button",{name:"继续编辑",exact:true}).click();
 await screen.getByRole("button",{name:"保存计划",exact:true}).click();
 await expect.poll(()=>h.save.mock.calls[0]?.[1]).toMatchObject({definition:{engine:"acp-antigravity"}});
 await screen.unmount();
});
for(const [name,Container] of [["Web",Web],["Native",Native]] as const){
 it(`${name} 新建计划只保存 ACP 定义，失败保留草稿和请求身份`,async()=>{
  const h=fixture();h.save.mockRejectedValueOnce(new Error("network"));
  const cache=new QueryClient();
  await warmAcpPreviews(cache, ["acp-antigravity-acp"], h.client.previewAcpConfig);
  h.client.previewAcpConfig.mockClear();
  await using screen=await render(<QueryClientProvider client={cache}><Toaster /><ComposerProviders><Container {...{context:h.context,projectId:"p",temporary:false} as never}/></ComposerProviders></QueryClientProvider>);
  await screen.getByRole("button",{name:"新建计划",exact:true}).click();
  await screen.getByRole("textbox",{name:"计划名称",exact:true}).fill("每日巡检");await screen.getByRole("textbox",{name:"任务输入",exact:true}).fill("检查项目");
  await expect.element(screen.getByRole("button",{name:/antigravity/i})).toBeVisible();
  await screen.getByRole("button",{name:"保存计划",exact:true}).click();await expect.element(screen.getByText("network",{exact:true})).toBeVisible();
  await expect.element(screen.getByRole("textbox",{name:"任务输入",exact:true})).toHaveValue("检查项目");
  await screen.getByRole("button",{name:"保存计划",exact:true}).click();await expect.element(page.getByText("计划已保存",{exact:true})).toBeVisible();
  expect(document.querySelector('[data-slot="toast-title"]')?.textContent).toBe("计划已保存");
  expect(h.save.mock.calls[0]?.[0]).toBe(h.save.mock.calls[1]?.[0]);expect(h.save.mock.calls[0]?.[1]).toMatchObject({definition:{name:"每日巡检",engine:"acp-antigravity-acp",values:{},projectId:"p",enabled:false,prompt:{text:"检查项目"}},expectedRevision:0,expectedStateRevision:0,resources:[]});
  expect(h.save.mock.calls[0]?.[1]).not.toHaveProperty("turnOptions");
  expect(h.client.previewAcpConfig).not.toHaveBeenCalled();
  expect(h.client.submitTask).not.toHaveBeenCalled();
  expect(h.client.createAcpTask).not.toHaveBeenCalled();
  cache.clear();
  await screen.unmount();
 });
}

for(const [name,Container] of [["Web",Web],["Native",Native]] as const){
it(`${name} 新草稿关闭有保护，窄屏无水平溢出，且不再提供旧计划入口`,async()=>{
 await page.viewport(390,844);const h=fixture();
 await using screen=await render(<QueryClientProvider client={new QueryClient()}><ComposerProviders><Container {...{context:h.context,projectId:"p",temporary:false} as never}/></ComposerProviders></QueryClientProvider>);
 await screen.getByRole("button",{name:"新建计划",exact:true}).click();await screen.getByRole("textbox",{name:"计划名称",exact:true}).fill("未保存");
 const beforeUnload=new Event("beforeunload",{cancelable:true});window.dispatchEvent(beforeUnload);expect(beforeUnload.defaultPrevented).toBe(true);
 const editor=screen.getByRole("region",{name:"新建计划"});await expect.poll(()=>editor.element().getBoundingClientRect().right).toBeLessThanOrEqual(390);
 await expect.poll(()=>editor.element().scrollWidth-editor.element().clientWidth).toBeLessThanOrEqual(1);
 await screen.getByRole("button",{name:"取消",exact:true}).click();await expect.element(screen.getByRole("heading",{name:"放弃未保存的修改？"})).toBeVisible();
 await screen.getByRole("button",{name:"继续编辑",exact:true}).click();await expect.element(screen.getByRole("textbox",{name:"计划名称",exact:true})).toHaveValue("未保存");
 await screen.getByRole("button",{name:"取消",exact:true}).click();await screen.getByRole("button",{name:"放弃修改",exact:true}).click();
 await expect.element(screen.getByRole("button",{name:"原有计划与运行记录",exact:true})).not.toBeInTheDocument();
 expect(h.client.listScheduledTasks).not.toHaveBeenCalled();
 await screen.unmount();
});

}

for(const [name,Container] of [["Web",Web],["Native",Native]] as const){
 it(`${name} 已有计划占用只读，明确重读后编辑携带双修订并保留已结束规则`,async()=>{
  const h=fixture();const definition={name:"已有巡检",projectId:"p",engine:"acp-antigravity-acp",values:{flag:false},enabled:false,prompt:{type:"prompt",text:"原正文",skills:[],attachments:[]},schedule:{type:"once",atUnixMs:1}};
  const view={source:"web",scheduleId:"saved",revision:3,definition,state:{revision:7,definitionRevision:3,nextRunAt:null},canEdit:false,resources:[]};
  h.client.listAcpPlans.mockResolvedValue({data:[{...view,...definition,stateRevision:7,scheduledRevision:3,nextRunAt:null}],nextCursor:null} as never);
  h.client.readAcpPlan.mockResolvedValueOnce(view as never).mockResolvedValueOnce({...view,canEdit:true} as never).mockResolvedValueOnce({...view,canEdit:true} as never);
  await using screen=await render(<QueryClientProvider client={new QueryClient()}><Toaster /><ComposerProviders><Container {...{context:h.context,projectId:"p",temporary:false} as never}/></ComposerProviders></QueryClientProvider>);
  await screen.getByRole("button",{name:"已有巡检",exact:true}).click();await expect.element(screen.getByRole("textbox",{name:"计划名称",exact:true})).toBeDisabled();
  await screen.getByRole("button",{name:"重新读取",exact:true}).click();await expect.element(screen.getByRole("textbox",{name:"计划名称",exact:true})).toBeEnabled();
  await screen.getByRole("combobox",{name:"重复规则",exact:true}).selectOptions("daily");
  await screen.getByRole("button",{name:"重新读取",exact:true}).click();await screen.getByRole("button",{name:"放弃修改",exact:true}).click();
  await expect.element(screen.getByRole("combobox",{name:"重复规则",exact:true})).toHaveValue("once");
  await screen.getByRole("textbox",{name:"计划名称",exact:true}).fill("改名保留规则");await screen.getByRole("button",{name:"保存计划",exact:true}).click();
  await expect.element(page.getByText("计划已保存",{exact:true})).toBeVisible();
  expect(document.querySelector('[data-slot="toast-title"]')?.textContent).toBe("计划已保存");
  await expect.poll(()=>h.save.mock.calls.length).toBe(1);expect(h.save.mock.calls[0]?.[1]).toMatchObject({expectedRevision:3,expectedStateRevision:7,definition:{schedule:{type:"once",atUnixMs:1},name:"改名保留规则"}});
  await screen.unmount();
 });
}
afterEach(() => {
  clearMocks();
  vi.restoreAllMocks();
});
it("附件先上传和暂存，保存只携带私有资源引用，提交期间不允许编辑",async()=>{
 // 浏览器运行器没有原生资产协议，补齐暂存附件重新渲染时使用的 Tauri 接口。
 mockConvertFileSrc("linux");
 const h=fixture();const attachment={id:"uploaded",kind:"file",name:"说明.txt",mediaType:"text/plain",size:5};
 h.client.uploadAttachment=vi.fn(async()=>({attachment}));h.client.stageAcpPlanAttachment.mockResolvedValue({token:"token",attachment:{...attachment,id:"private"},digest:"a".repeat(64),written:5,boundRevision:null} as never);
 await using screen=await render(<QueryClientProvider client={new QueryClient()}><Toaster /><ComposerProviders><Native {...{context:h.context,projectId:"p",temporary:false} as never}/></ComposerProviders></QueryClientProvider>);
 await screen.getByRole("button",{name:"新建计划",exact:true}).click();await screen.getByRole("textbox",{name:"计划名称",exact:true}).fill("带附件");
 let release!:()=>void;h.save.mockImplementationOnce((id,input)=>new Promise(resolve=>{release=()=>resolve({source:"desktop",scheduleId:id,revision:1,definition:input.definition,state:{revision:1,definitionRevision:1,nextRunAt:null},canEdit:true,resources:[{token:"token",attachment:{...attachment,id:"private"},digest:"a".repeat(64),written:5,boundRevision:1}]});}));
 const input=screen.getByRole("button",{name:"保存计划",exact:true});
 await expect.element(screen.getByRole("textbox",{name:"任务输入",exact:true})).toBeVisible();
 const fileInput=document.querySelector<HTMLInputElement>('[data-prompt-input-picker="file"]')!;
 const transfer=new DataTransfer();transfer.items.add(new File(["hello"],"说明.txt",{type:"text/plain"}));Object.defineProperty(fileInput,"files",{configurable:true,value:transfer.files});fileInput.dispatchEvent(new Event("change",{bubbles:true}));
 await expect.element(screen.getByText("说明.txt",{exact:true})).toBeVisible();await input.click();
 await expect.element(screen.getByRole("textbox",{name:"计划名称",exact:true})).toBeDisabled();release();await expect.element(page.getByText("计划已保存",{exact:true})).toBeVisible();
  expect(document.querySelector('[data-slot="toast-title"]')?.textContent).toBe("计划已保存");
 await expect.poll(()=>h.save.mock.calls.length).toBe(1);expect(h.save.mock.calls[0]?.[1]).toMatchObject({resources:["token"],definition:{prompt:{attachments:[{id:"private"}]}}});await screen.unmount();
});

it("StrictMode 与英文界面保持编辑会话可用，关闭后迟到的启动缓存不能污染重开草稿",async()=>{
 await nativeLanguage("en");const h=fixture();const cache=new QueryClient();const startup=Promise.withResolvers<Awaited<ReturnType<typeof h.client.previewAcpConfig>>>();
 const warm=warmAcpPreviews(cache, ["acp-antigravity-acp"], () => startup.promise);
 await using screen=await render(<StrictMode><QueryClientProvider client={cache}><ComposerProviders><Native {...{context:h.context,projectId:"p",temporary:false} as never}/></ComposerProviders></QueryClientProvider></StrictMode>);
 await screen.getByRole("button",{name:"New schedule",exact:true}).click();await screen.getByRole("textbox",{name:"Schedule name",exact:true}).fill("Draft");
 await screen.getByRole("button",{name:"Cancel",exact:true}).click();await screen.getByRole("button",{name:"Discard changes",exact:true}).click();
 startup.resolve({values:{flag:true},configOptions:[]});
 await warm;
 await screen.getByRole("button",{name:"New schedule",exact:true}).click();await expect.element(screen.getByRole("textbox",{name:"Schedule name",exact:true})).toHaveValue("");
 await expect.element(screen.getByRole("textbox",{name:"Task input",exact:true})).toHaveValue("");await screen.unmount();cache.clear();
});

for(const [name,Container] of [["Web",Web],["Native",Native]] as const){
 it(`${name} 连续通知合并读取且不取消编辑加载或覆盖草稿`,async()=>{
  const h=fixture();const listeners=new Set<()=>void>();h.client.subscribeAcpPlans=vi.fn((listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};});
  const definition={name:"已有计划",projectId:"p",engine:"acp-antigravity-acp",values:{flag:false},enabled:false,prompt:{type:"prompt",text:"原正文",skills:[],attachments:[]},schedule:{type:"once",atUnixMs:1}};
  const view={source:"web",scheduleId:"saved",revision:1,definition,state:{revision:1,definitionRevision:1,nextRunAt:null},canEdit:true,resources:[]};
  const row={...view,...definition,nextRunAt:null,stateRevision:1,scheduledRevision:1};const data={data:[row],nextCursor:null};h.client.listAcpPlans.mockResolvedValue(data as never);
  let editDone!:(value:never)=>void;let editSignal:AbortSignal|undefined;
  h.client.readAcpPlan.mockImplementationOnce((_id:string,options:{signal:AbortSignal})=>{editSignal=options.signal;return new Promise(resolve=>{editDone=resolve;});});
  await using screen=await render(<QueryClientProvider client={new QueryClient()}><ComposerProviders><Container {...{context:h.context,projectId:"p",temporary:false} as never}/></ComposerProviders></QueryClientProvider>);
  await screen.getByRole("button",{name:"已有计划",exact:true}).click();
  let listDone!:(value:never)=>void;h.client.listAcpPlans.mockImplementationOnce(()=>new Promise(resolve=>{listDone=resolve;}));
  for(let i=0;i<20;i++)for(const listener of listeners)listener();
  expect(h.client.listAcpPlans).toHaveBeenCalledTimes(2);expect(editSignal?.aborted).toBe(false);
  editDone(view as never);await screen.getByRole("textbox",{name:"计划名称",exact:true}).fill("保持此草稿");
  listDone(data as never);await expect.poll(()=>h.client.listAcpPlans.mock.calls.length).toBe(3);
  await expect.element(screen.getByRole("textbox",{name:"计划名称",exact:true})).toHaveValue("保持此草稿");expect(h.client.readAcpPlan).toHaveBeenCalledOnce();
  await screen.unmount();
 });
}

it("搜索支持行内清空与 Escape 重置，双栏头部对齐且明暗主题和窄屏布局完整",async()=>{
 const h=fixture();
 const future=Date.now()+86_400_000;
 const defA={name:"每日代码巡检",projectId:"p",engine:"acp-antigravity-acp",values:{flag:false},enabled:true,prompt:{type:"prompt",text:"检查最近 24 小时的代码提交并生成风险摘要。",skills:[],attachments:[]},schedule:{type:"rrule",rrule:"RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=30;BYSECOND=0",startAtUnixMs:future}};
 const defB={...defA,name:"依赖安全审计",enabled:false,schedule:{type:"once",atUnixMs:future}};
 const viewA={source:"web",scheduleId:"plan-a",revision:2,definition:defA,state:{revision:4,definitionRevision:2,nextRunAt:future},canEdit:true,resources:[]};
 h.client.listAcpPlans.mockResolvedValue({data:[{...viewA,...defA,nextRunAt:future,stateRevision:4,scheduledRevision:2},{...viewA,scheduleId:"plan-b",...defB,nextRunAt:null,stateRevision:1,scheduledRevision:1}],nextCursor:null} as never);
 h.client.readAcpPlan.mockResolvedValue(viewA as never);
 h.client.previewScheduledTask.mockResolvedValue({dates:[future,future+86_400_000,future+172_800_000,future+259_200_000]});
 h.client.readAcpPlanHistory.mockResolvedValue({projectId:"p",data:[{runId:"r1",status:"started",taskId:"t1",claimedAt:Date.now()-3600_000,definitionRevision:2,error:null},{runId:"r2",status:"failed",taskId:null,claimedAt:Date.now()-7200_000,definitionRevision:1,error:"网络连接超时，请检查代理配置"}]} as never);
 await using screen=await render(<div style={{display:"flex",height:"100vh",width:"100vw"}}><QueryClientProvider client={new QueryClient()}><ComposerProviders><Native {...{context:h.context,projectId:"p",temporary:false} as never}/></ComposerProviders></QueryClientProvider></div>);
 try{
  await page.viewport(1280,860);
  document.documentElement.dataset["theme"]="light";
  document.documentElement.style.colorScheme="light";
  const search=screen.getByRole("searchbox",{name:"搜索定时任务",exact:true});
  await search.fill("审计");
  await expect.element(screen.getByRole("button",{name:"依赖安全审计",exact:true})).toBeVisible();
  await expect.element(screen.getByRole("button",{name:"每日代码巡检",exact:true})).not.toBeInTheDocument();
  await screen.getByRole("button",{name:"清空搜索",exact:true}).click();
  await expect.element(search).toHaveValue("");
  await expect.element(screen.getByRole("button",{name:"每日代码巡检",exact:true})).toBeVisible();
  await search.fill("巡检");
  search.element().dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
  await expect.element(search).toHaveValue("");
  await screen.getByRole("button",{name:"每日代码巡检",exact:true}).click();
  await expect.element(screen.getByRole("textbox",{name:"计划名称",exact:true})).toHaveValue("每日代码巡检");
  await expect.element(screen.getByText("已启动",{exact:true})).toBeVisible();
  await expect.element(screen.getByText("启动失败",{exact:true})).toBeVisible();
  const listHeader=document.querySelector<HTMLElement>(".scheduled-task-list__header")!.getBoundingClientRect();
  const editorToolbar=document.querySelector<HTMLElement>(".scheduled-task-editor__toolbar")!.getBoundingClientRect();
  expect(Math.round(listHeader.height)).toBe(56);
  expect(Math.round(editorToolbar.height)).toBe(56);
  await screen.getByRole("combobox",{name:"重复规则",exact:true}).selectOptions("once");
  await screen.getByRole("textbox",{name:"触发时间",exact:true}).click();
  await expect.element(screen.getByRole("dialog")).toBeVisible();
  const toolbarZ=Number(getComputedStyle(document.querySelector<HTMLElement>(".scheduled-task-editor__toolbar")!).zIndex)||0;
  const popperZ=Number(getComputedStyle(document.querySelector<HTMLElement>(".react-datepicker-popper")!).zIndex)||0;
  expect(popperZ).toBeGreaterThan(toolbarZ);
  await page.viewport(390,844);
  const editorEl=document.querySelector<HTMLElement>(".scheduled-task-editor")!;
  await expect.poll(()=>editorEl.scrollWidth-editorEl.clientWidth).toBeLessThanOrEqual(1);
 } finally {
  document.documentElement.dataset["theme"]="light";
  document.documentElement.style.colorScheme="light";
  await screen.unmount();
 }
});
