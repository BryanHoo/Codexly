import { useRevealSplitComposer } from "./split-composer.js";
import { useStableCallback } from "./use-stable-callback.js";
import type { AgentSkill } from "@codexly/protocol";
import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ComponentProps,
} from "react";

import { PromptInputTextarea } from "../agent/prompt-input-controls.js";
import {
  isPromptInputNewlineShortcut,
  isPromptInputComposing,
} from "../agent/prompt-input-context.js";
import {
  parsePromptReferenceText,
  serializePromptSkillContent,
  type PromptSkillContent,
} from "@codexly/frontend-core/prompt-content";

function resize(input: HTMLTextAreaElement) {
  // 旧版 WebView 不支持 field-sizing，只有这些环境需要同步测量内容高度。
  if (typeof CSS !== "undefined" && CSS.supports("field-sizing", "content")) return;
  input.style.height = "auto";
  input.style.height = String(input.scrollHeight) + "px";
}

export type PromptSkillEditorHandle = Readonly<{
  focus: (offset?: number) => void;
  getContent: () => PromptSkillContent;
  replace: (content: PromptSkillContent, cursorOffset?: number) => void;
}>;

type PromptSkillEditorProps = Omit<
  ComponentProps<typeof PromptInputTextarea>,
  "children" | "defaultValue" | "content" | "onChange" | "value"
> &
  Readonly<{
    content: PromptSkillContent;
    onChange: (content: PromptSkillContent, serializedText: string, cursorOffset: number) => void;
    skills: readonly AgentSkill[];
    scope: string;
  }>;

export const PromptSkillEditor = forwardRef<PromptSkillEditorHandle, PromptSkillEditorProps>(
  function PromptSkillEditor(
    { content, onChange, onKeyDown, scope, skills, ...props },
    forwardedRef,
  ) {
    const revealComposer = useRevealSplitComposer();
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const contentRef = useRef(content);
    const emitChange = useStableCallback(onChange);
    const previousScopeRef = useRef<string | undefined>(undefined);
    const skillsScopeRef = useRef<string | undefined>(undefined);

    const replace = useCallback((nextContent: PromptSkillContent, cursorOffset?: number) => {
      const input = inputRef.current;
      contentRef.current = nextContent;
      if (input === null) {
        return;
      }
      const value = serializePromptSkillContent(nextContent);
      input.value = value;
      resize(input);
      input.dataset["serializedValue"] = value;
      if (cursorOffset !== undefined) {
        input.setSelectionRange(cursorOffset, cursorOffset);
      }
    }, []);

    const readCurrentContent = useStableCallback(
      (input: HTMLTextAreaElement): PromptSkillContent => {
        if (serializePromptSkillContent(contentRef.current) === input.value) {
          return contentRef.current;
        }
        // 提交与输入事件都从可见文本重建引用，防止尚未同步的编辑发送旧 Skill。
        const nextContent = parsePromptReferenceText(input.value, contentRef.current, skills);
        resize(input);
        contentRef.current = nextContent;
        input.dataset["serializedValue"] = input.value;
        emitChange(nextContent, input.value, input.selectionStart);
        return nextContent;
      },
    );

    useImperativeHandle(
      forwardedRef,
      () => ({
        focus(offset) {
          revealComposer?.();
          const input = inputRef.current;
          input?.focus();
          if (offset !== undefined) {
            input?.setSelectionRange(offset, offset);
          }
        },
        getContent() {
          const input = inputRef.current;
          return input === null ? contentRef.current : readCurrentContent(input);
        },
        replace,
      }),
      [readCurrentContent, replace, revealComposer],
    );

    useLayoutEffect(() => {
      if (previousScopeRef.current !== scope) {
        previousScopeRef.current = scope;
        replace(content);
      }
    }, [content, replace, scope]);

    useLayoutEffect(() => {
      if (skillsScopeRef.current !== scope) {
        // 路由刚切换时，父级尚未恢复当前项目草稿，不得用旧输入覆盖新作用域。
        skillsScopeRef.current = scope;
        return;
      }
      const input = inputRef.current;
      if (input === null || skills.length === 0) {
        return;
      }
      if (!input.value.includes("$")) return;
      const recognized = parsePromptReferenceText(input.value, contentRef.current, skills);
      contentRef.current = recognized;
      emitChange(recognized, input.value, input.selectionStart);
    }, [scope, skills, emitChange]);

    const serialized = serializePromptSkillContent(content);

    return (
      <PromptInputTextarea
        {...props}
        data-prompt-skill-editor=""
        data-serialized-value={serialized}
        defaultValue={serialized}
        onChange={(event) => {
          readCurrentContent(event.currentTarget);
        }}
        onFocus={(event) => {
          resize(event.currentTarget);
          props.onFocus?.(event);
        }}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (
            event.defaultPrevented ||
            isPromptInputComposing(event.nativeEvent) ||
            !isPromptInputNewlineShortcut(event)
          ) {
            return;
          }
          event.preventDefault();
          const input = event.currentTarget;
          const cursor = input.selectionStart + 1;
          input.setRangeText("\n", input.selectionStart, input.selectionEnd, "end");
          input.setSelectionRange(cursor, cursor);
          readCurrentContent(input);
        }}
        ref={inputRef}
      />
    );
  },
);
