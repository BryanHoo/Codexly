import "../../src/shared/styles/globals.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useQueuedEdit } from "@codexly/ui/core/queued-edit";
import { createRef, useImperativeHandle, useRef, useState } from "react";
import { expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";
import { useComposerQueue } from "../../../apps/web/src/features/workbench/hooks/use-composer-queue.js";
import { serializePromptSkillContent } from "../../../apps/web/src/features/workbench/components/prompt-skill-content.js";

const item = {
  id: "a",
  revision: 1,
  text: "原消息",
  attachments: [],
  skills: [],
  status: "queued",
  clientUserMessageId: "m",
};
const input = { type: "prompt", text: "新消息", attachments: [], skills: [] } as const;

function fixture(client: object, initial = "草稿") {
  const ref = createRef<ReturnType<typeof useComposerQueue>>();
  const onError = vi.fn();
  function Harness() {
    const [text, setText] = useState(initial);
    const surface = useRef<HTMLDivElement>(null);
    const current = useComposerQueue({
      client: client as never,
      projectId: "p",
      taskId: "t",
      routeScope: "p:t",
      runtime: undefined,
      handleAttachmentsChange: vi.fn(),
      skillEditorRef: { current: null },
      skills: [],
      replacePromptContent: (content) => setText(serializePromptSkillContent(content)),
    });
    useImperativeHandle(ref, () => current);
    const edit = useQueuedEdit(
      current,
      { routeScope: "p:t", commandSurfaceRef: surface, setMutationError: onError },
      !!text,
      () => true,
      (key) =>
        ({
          "composer.editQueuedTooltip": "编辑",
          "composer.overwriteDraft": "是否覆盖？",
          "composer.confirmOverwrite": "是",
          "actions.cancel": "取消",
          "actions.close": "关闭",
        })[key],
    );
    return (
      <>
        <div ref={surface}>
          <input value={text} readOnly />
          {current.queuedPrompts.map((p) => (
            <button key={p.id} onClick={() => edit.request(p)}>
              {p.text}
            </button>
          ))}
        </div>
        {edit.dialog}
      </>
    );
  }
  const tree = (
    <QueryClientProvider client={new QueryClient()}>
      <Harness />
    </QueryClientProvider>
  );
  return { tree, queue: () => ref.current!, onError };
}

test("取消不修改队列，失败保留草稿，确认并成功后才覆盖", async () => {
  const update = vi
    .fn()
    .mockRejectedValueOnce(new Error("失败"))
    .mockResolvedValue({ queue: { data: [{ ...item, status: "editing", revision:2 }] } });
  const view = fixture({
    listQueuedSubmissions: async () => ({ data: [item] }),
    updateQueuedSubmission: update,
  });
  await using screen = await render(view.tree);
  await expect.element(screen.getByRole("button", { name: item.text })).toBeVisible();
  const edit = screen.getByRole("button", { name: item.text });
  await edit.click();
  await page.getByRole("button", { name: "取消" }).click();
  expect(update).not.toHaveBeenCalled();
  await edit.click();
  await page.getByRole("button", { name: "是" }).click();
  await vi.waitFor(() => expect(view.onError).toHaveBeenCalledOnce());
  await expect.element(screen.getByRole("textbox")).toHaveValue("草稿");
  await edit.click();
  await page.getByRole("button", { name: "是" }).click();
  await expect.element(screen.getByRole("textbox")).toHaveValue(item.text);
  await vi.waitFor(() => expect(view.queue().editingId).toBe("a"));
  expect(update.mock.calls.at(-1)?.[5]).toMatchObject({ expectedRevision:1 });
  const conflict = Object.assign(new Error("已变更"),{code:"QUEUE_CHANGED"});
  update.mockRejectedValueOnce(new Error("断线")).mockRejectedValueOnce(conflict);
  await expect(view.queue().saveQueuedSubmission(input)).rejects.toThrow("断线");
  await expect(view.queue().saveQueuedSubmission(input)).rejects.toThrow("已变更");
  expect(update.mock.calls.at(-1)?.[5]).toMatchObject({ expectedRevision:2 });
  expect(update.mock.calls.at(-1)).toEqual(update.mock.calls.at(-2));
  await expect.element(screen.getByRole("textbox")).toHaveValue(item.text);
  await vi.waitFor(() => expect(view.queue().editingId).toBeUndefined());
});

test("其他窗口编辑时独立入队，同一内容失败重试复用消息身份", async () => {
  const queue = { data: [{ ...item, status: "editing", revision:2 }] };
  const add = vi.fn().mockRejectedValueOnce(new Error("断线")).mockResolvedValue({ queue });
  const view = fixture({ listQueuedSubmissions: async () => queue, addQueuedSubmission: add });
  await using screen = await render(view.tree);
  await expect.element(screen.getByRole("button", { name: item.text })).toBeVisible();
  expect(view.queue().editingId).toBeUndefined();
  await expect(view.queue().saveQueuedSubmission(input)).rejects.toThrow("断线");
  await view.queue().saveQueuedSubmission(input);
  await view.queue().saveQueuedSubmission(input);
  expect(add.mock.calls[0]![3]).toEqual(expect.any(String));
  expect(add.mock.calls[1]).toEqual(add.mock.calls[0]);
  expect(add.mock.calls[2]![3]).not.toBe(add.mock.calls[0]![3]);
});

test("删除响应乱序时以服务端最终队列为准", async () => {
  const second = { ...item, id: "b", text: "第二条" };
  const late = Promise.withResolvers<unknown>();
  const read = vi
    .fn()
    .mockResolvedValueOnce({ data: [item, second] })
    .mockResolvedValue({ data: [] });
  const remove = vi
    .fn()
    .mockReturnValueOnce(late.promise)
    .mockResolvedValue({ queue: { data: [] } });
  const view = fixture({ listQueuedSubmissions: read, deleteQueuedSubmission: remove });
  await using screen = await render(view.tree);
  await expect.element(screen.getByRole("button", { name: item.text })).toBeVisible();
  const first = view.queue().removeQueuedPrompt("a");
  await view.queue().removeQueuedPrompt("b");
  late.resolve({ queue: { data: [second] } });
  await first;
  await vi.waitFor(() => expect(view.queue().queuedPrompts).toEqual([]));
  expect(read).toHaveBeenCalledTimes(2);
});

test("空输入框直接编辑，等待回执期间禁止输入", async () => {
  const pending = Promise.withResolvers<unknown>();
  const view = fixture(
    {
      listQueuedSubmissions: async () => ({ data: [item] }),
      updateQueuedSubmission: () => pending.promise,
    },
    "",
  );
  await using screen = await render(view.tree);
  await screen.getByRole("button", { name: item.text }).click();
  expect(page.getByRole("dialog").query()).toBeNull();
  expect(screen.container.querySelector("input")?.closest("[inert]")).toBeTruthy();
  pending.resolve({ queue: { data: [{ ...item, status: "editing", revision:2 }] } });
  await expect.element(screen.getByRole("textbox")).toHaveValue(item.text);
});
