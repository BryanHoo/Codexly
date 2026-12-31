import type { AgentSkill, ProjectFileSearchEntry } from "@/protocol/index.js";
import { expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";

import { PromptInput } from "../../../shared/components/agent/prompt-input.js";
import {
  PromptSkillEditor,
  type PromptSkillEditorHandle,
} from "@codexly/ui/core/prompt-skill-editor";
import {
  insertPromptFileReference,
  insertPromptSkill,
  toPromptSkillSubmission,
} from "@codexly/frontend-core/prompt-content";
import { createRef, useRef, useState } from "react";
import { useComposerInputReset } from "@codexly/workbench/use-composer-input-reset";
import { createComposerDraftStore } from "@codexly/ui/core/composer-drafts";
import {
  createPromptSkillContent,
  serializePromptSkillContent,
} from "@codexly/frontend-core/prompt-content";

const skill = {
  id: "/skills/review/SKILL.md",
  name: "review",
  displayName: "Review",
} as AgentSkill;
const file = {
  name: "main.ts",
  path: "src/main.ts",
  rootId: "root",
  rootPath: "/project",
} as ProjectFileSearchEntry;

it("用纯文本编辑 skill 和文件引用，并同步提交内容", async () => {
  const ref = createRef<PromptSkillEditorHandle>();
  const onChange = vi.fn();
  await using screen = await render(
    <PromptSkillEditor
      content={[
        { skill, type: "skill" },
        { text: " ", type: "text" },
        { file, type: "file" },
      ]}
      onChange={onChange}
      placeholder="输入"
      ref={ref}
      scope="test"
      skills={[skill]}
    />,
  );
  const input = screen.container.querySelector("textarea")!;
  expect(input.value).toBe("$review @/project/src/main.ts");
  expect(
    screen.container.querySelector(
      "[contenteditable], [data-prompt-skill-id], [data-prompt-file-path]",
    ),
  ).toBeNull();

  await screen.getByRole("textbox").fill("@/project/src/main.ts changed");
  expect(toPromptSkillSubmission(ref.current!.getContent())).toEqual({
    skills: [],
    text: "@/project/src/main.ts changed",
  });
  expect(onChange).toHaveBeenCalled();
});

it.each([
  {
    initial: "/review 修复另一个问题",
    partial: "$rev 修复另一个问题",
    select: (text: string) =>
      insertPromptSkill([{ text, type: "text" }], { start: 0, end: 7 }, skill),
  },
  {
    initial: "检查 @ma 并继续",
    partial: "检查 @/project/src/mai 并继续",
    select: (text: string) =>
      insertPromptFileReference([{ text, type: "text" }], { start: 3, end: 6 }, file),
  },
])("选择引用后删除一半再发送：$initial", async ({ initial, partial, select }) => {
  const ref = createRef<PromptSkillEditorHandle>();
  const submitted = vi.fn();
  await using screen = await render(
    <PromptInput
      onSubmit={(message) => {
        submitted({ message, snapshot: toPromptSkillSubmission(ref.current!.getContent()) });
      }}
    >
      <PromptSkillEditor
        content={[{ text: initial, type: "text" }]}
        onChange={() => undefined}
        placeholder="输入"
        ref={ref}
        scope="test"
        skills={[skill]}
      />
      <button type="submit">发送</button>
    </PromptInput>,
  );
  ref.current!.replace(select(initial));
  await screen.getByRole("textbox").fill(partial);
  await screen.getByRole("button", { name: "发送" }).click();
  expect(submitted).toHaveBeenCalledExactlyOnceWith({
    message: { files: [], text: partial },
    snapshot: { skills: [], text: partial },
  });
});

it("迟到的提交回执不能丢弃输入事件尚未同步的新正文", async () => {
  const sent = createPromptSkillContent("已发送");
  const drafts = createComposerDraftStore();
  const scope = "original";
  drafts.put(scope, { content: sent, attachments: [] });
  const binding = {
    scope,
    clear: () => drafts.clear(scope),
    read: () => drafts.read(scope),
    update: (apply: Parameters<typeof drafts.update>[1]) => drafts.update(scope, apply),
  };
  function Harness() {
    const [content, setPromptContent] = useState(sent);
    const skillEditorRef = useRef<PromptSkillEditorHandle>(null);
    const { clearComposerInput } = useComposerInputReset({
      binding,
      skillEditorRef,
      historyDraftRef: useRef(sent),
      setPromptContent,
      replacePromptContent: vi.fn(),
      handleAttachmentsChange: vi.fn(),
      setAttachments: vi.fn(),
      setHistoryIndex: vi.fn(),
    });
    return (
      <>
        <PromptSkillEditor
          content={content}
          skills={[]}
          scope={scope}
          ref={skillEditorRef}
          onChange={(next) => {
            setPromptContent(next);
            drafts.put(scope, { content: next, attachments: [] });
          }}
        />
        <button onClick={() => clearComposerInput(sent, [])}>确认回执</button>
      </>
    );
  }
  await using screen = await render(<Harness />);
  const input = screen.container.querySelector("textarea")!;
  input.value = "新的输入";
  await screen.getByRole("button", { name: "确认回执" }).click();
  expect(input.value).toBe("新的输入");
  expect(serializePromptSkillContent(drafts.read(scope).content)).toBe("新的输入");
});
