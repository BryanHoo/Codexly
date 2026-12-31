import type { AgentQueuedSubmission } from "@/protocol/index.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef } from "react";
import { expect, test, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import type { NativeMutationClient } from "../../projects/project-queries.js";
import { useComposerQueue } from "@codexly/ui/core/use-composer-queue";
import { serializePromptSkillContent, type PromptSkillContent } from "@codexly/frontend-core/prompt-content";

const queuedSubmission: AgentQueuedSubmission = {
  attachments: [
    {
      detail: "auto",
      id: "/attachments/guide.png",
      kind: "image",
      mediaType: "image/png",
      name: "guide.png",
      size: 128,
    },
    {
      id: "/attachments/context.txt",
      kind: "file",
      mediaType: "text/plain",
      name: "context.txt",
      size: 64,
    },
  ],
  clientUserMessageId: "message-a",
  id: "queue-a",
  skills: [],
  status: "queued",
  text: "检查引导信息",
};

test("queue add retries preserve identity and successful later submissions get a new identity", async () => {
  const onError = vi.fn();
  const addQueuedSubmission = vi.fn().mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValue({ queue:{data: [{...queuedSubmission,text:"旧回执"}]} });
  const client = { getProjectAttachmentUrl:vi.fn(), addQueuedSubmission, listQueuedSubmissions: async () => ({ data: [{...queuedSubmission,text:"其他端已编辑"}] }) } as unknown as NativeMutationClient;
  const input = { type: "prompt" as const, text: "same input", attachments: [], skills: [] };
  function Harness() {
    const queue = useComposerQueue({ client, handleAttachmentsChange: vi.fn(),
      projectId: "project-a", replacePromptContent: vi.fn(), routeScope: "project-a:task-a", runtime: undefined,
      skillEditorRef: { current: null }, skills: [], taskId: "task-a" });
    return <><button onClick={() => void queue.saveQueuedSubmission(input).catch(onError)}>排队</button>
      <output>{queue.queuedPrompts[0]?.text}</output></>;
  }
  await using screen = await render(<QueryClientProvider client={new QueryClient()}><Harness /></QueryClientProvider>);
  await screen.getByRole("button", { name: "排队", exact: true }).click();
  await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
  await screen.getByRole("button", { name: "排队", exact: true }).click();
  await vi.waitFor(() => expect(addQueuedSubmission).toHaveBeenCalledTimes(2));
  expect(addQueuedSubmission.mock.calls[1]).toEqual(addQueuedSubmission.mock.calls[0]);
  await expect.element(screen.getByRole("status")).toHaveTextContent("其他端已编辑");
  await screen.getByRole("button", { name: "排队", exact: true }).click();
  await vi.waitFor(() => expect(addQueuedSubmission).toHaveBeenCalledTimes(3));
  expect(addQueuedSubmission.mock.calls[2]?.[4]).not.toEqual(addQueuedSubmission.mock.calls[1]?.[4]);
});

test.each([undefined, "turn-a"])("排队投递绑定当前回合，丢失响应后用原键恢复回执 (%s)", async activeTurnId => {
  const onError = vi.fn();
  const startQueuedSubmission = vi.fn().mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValue({queue: {data:[]}, turn:{id:activeTurnId ?? "next"}});
  const client = { getTaskAttachmentUrl:()=>"asset:task", getProjectAttachmentUrl:()=>"asset:project",
    listQueuedSubmissions: async () => ({data:[queuedSubmission]}), startQueuedSubmission } as unknown as NativeMutationClient;
  function Harness() {
    const queue = useComposerQueue({client, handleAttachmentsChange:vi.fn(),
      projectId:"project-a", replacePromptContent:vi.fn(), routeScope:"project-a:task-a", runtime:{activeTurnId, readSnapshot:()=>undefined},
      skillEditorRef:{current:null}, skills:[], taskId:"task-a"});
    return queue.queuedPrompts.map((prompt)=><button key={prompt.id} disabled={prompt.status!=="queued"}
      onClick={()=>void queue.sendQueuedPrompt(prompt).catch(onError)}>投递</button>);
  }
  await using screen = await render(<QueryClientProvider client={new QueryClient()}><Harness /></QueryClientProvider>);
  const send=screen.getByRole("button",{name:"投递"});
  await send.click();
  await vi.waitFor(()=>expect(onError).toHaveBeenCalledOnce());
  await send.click();
  await vi.waitFor(()=>expect(startQueuedSubmission).toHaveBeenCalledTimes(2));
  expect(startQueuedSubmission.mock.calls[1]).toEqual(startQueuedSubmission.mock.calls[0]);
  expect(startQueuedSubmission.mock.calls[0]).toEqual(["project-a","task-a","queue-a",{expectedRevision:1,idempotencyKey:expect.any(String),...(activeTurnId ? {expectedTurnId:activeTurnId} : {})}]);
  await expect.element(send).toBeDisabled();
});

test.each(["moved","failed"])("服务端重排后采用确认的队列，冲突则刷新 (%s)",async outcome=>{
  const error = new Error("conflict");
  const onError=vi.fn();
  const a=queuedSubmission;
  const b={...a,id:"queue-b",text:"第二条"};
  const listQueuedSubmissions=vi.fn().mockResolvedValueOnce({data:[b,a]}).mockResolvedValue({data:[b]});
  const reorderQueuedSubmissions=vi.fn(async()=>{
    if (outcome==="failed") throw error;
    return {queue:{data:[a,b]}};
  });
  const client={listQueuedSubmissions, reorderQueuedSubmissions, getProjectAttachmentUrl:()=>"asset:test"} as unknown as NativeMutationClient;
  function Harness() {
    const queue=useComposerQueue({client, handleAttachmentsChange:vi.fn(),projectId:"project-a",replacePromptContent:vi.fn(),
      routeScope:"project-a:task-a",runtime:undefined,skillEditorRef:{current:null},skills:[],taskId:"task-a"});
    return <><output>{queue.queuedPrompts.map(p=>p.id).join(",")}</output>{queue.queuedPrompts.map(p=>
      <button key={p.id} onClick={()=>void queue.moveQueuedPrompt(p.id,-1).catch(onError)}>{p.text}</button>)}</>;
  }
  await using screen=await render(<QueryClientProvider client={new QueryClient()}><Harness /></QueryClientProvider>);
  await screen.getByRole("button",{name:a.text}).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent(outcome==="moved" ? "queue-a,queue-b" : /^queue-b$/u);
  expect(reorderQueuedSubmissions).toHaveBeenCalledWith("project-a","task-a",["queue-a","queue-b"],expect.objectContaining({idempotencyKey:expect.any(String)}));
  expect(onError.mock.calls).toEqual(outcome==="failed" ? [[error]] : []);
});

test("编辑队列时保留任务内的附件引用及选区",async()=>{
  const updateQueuedSubmission=vi.fn(async()=>({queue:{data:[{...queuedSubmission,status:"editing"}]}}));
  const client={
    getProjectAttachmentUrl: (_p:string, id:string)=>`asset:${id}`,
    listQueuedSubmissions:async()=>({data:[queuedSubmission]}),
    updateQueuedSubmission,
  } as unknown as NativeMutationClient;
  const handleAttachmentsChange = vi.fn();
  const editorRef = createRef<HTMLTextAreaElement>();
  const replacePromptContent = vi.fn((content: PromptSkillContent, offset?: number) => {
    const input = editorRef.current!;
    input.value = serializePromptSkillContent(content);
    if (offset !== undefined) input.setSelectionRange(offset, offset);
  });

  function Harness() {
    const queue = useComposerQueue({
      client,
      handleAttachmentsChange,
      projectId: "project-a",
      replacePromptContent,
      routeScope: "project-a:task-a:/work",
      runtime: undefined,
      skillEditorRef: { current: {
        focus(offset) {
          const input = editorRef.current!;
          input.focus();
          if (offset !== undefined) input.setSelectionRange(offset, offset);
        },
        getContent: () => [],
        replace: replacePromptContent,
      } },
      skills: [],
      taskId: "task-a",
    });
    return <><textarea ref={editorRef} data-editing={queue.editingId !== undefined} />{queue.queuedPrompts.map((prompt) => (
      <button key={prompt.id} onClick={() => void queue.editQueuedPrompt(prompt).then(() => {
        const input = editorRef.current!;
        input.setSelectionRange(0, input.value.length);
      })}>
        编辑排队消息
      </button>
    ))}</>;
  }

  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness />
    </QueryClientProvider>,
  );
  await screen.getByRole("button", { name: "编辑排队消息" }).click();

  await vi.waitFor(() => {
    expect(editorRef.current?.dataset["editing"]).toBe("true");
    expect(updateQueuedSubmission).toHaveBeenCalledWith("project-a","task-a","queue-a",expect.objectContaining({
      attachments:queuedSubmission.attachments.map(({id})=>({id})),text:queuedSubmission.text
    }),"editing",expect.objectContaining({idempotencyKey:expect.any(String)}));
    expect(handleAttachmentsChange).toHaveBeenCalledWith(
      queuedSubmission.attachments.map(({id})=>expect.objectContaining({id,source:"host"})));
  });
  expect(replacePromptContent).toHaveBeenCalled();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(editorRef.current!.selectionStart).toBe(0);
  expect(editorRef.current!.selectionEnd).toBe(queuedSubmission.text.length);
});
