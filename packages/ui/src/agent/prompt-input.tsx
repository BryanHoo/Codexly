import { useStableCallback } from "../core/use-stable-callback.js";
import {
  decodeMessageClipboard,
  readCopiedAttachments,
} from "@codexly/frontend-core/message-clipboard";
import { useRevealSplitComposer } from "../core/split-composer.js";
import { usePromptInputDrop, type NativeAttachmentDrop } from "./prompt-input-drop.js";
import { InputGroup } from "../core/input-group.js";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormHTMLAttributes,
  type SubmitEvent,
} from "react";
import { v4 as createUuid } from "uuid";
import { useAgentTranslation } from "./locale.js";

import {
  PromptInputAttachmentsContext,
  type BrowserPromptInputAttachment,
  type PromptInputAttachment,
  type PromptInputAttachmentKind,
  type PromptInputAttachmentsContextValue,
  type PromptInputError,
  type PromptInputMessage,
} from "./prompt-input-context.js";

type PromptInputProps = Omit<FormHTMLAttributes<HTMLFormElement>, "onError" | "onSubmit"> & {
  attachments?: readonly PromptInputAttachment[];
  disabled?: boolean;
  fileAccept?: string;
  globalDrop?: boolean;
  nativeDrop?: NativeAttachmentDrop | undefined;
  onDropError?: (error: Error) => void;
  copiedAttachmentUrl?: (projectId: string, taskId: string, attachmentId: string) => string;
  onCopiedAttachmentError?: (count: number) => void;
  imageAccept?: string;
  maxFileTotalSize?: number;
  maxFileSize?: number;
  maxTextSize?: number;
  maxImageSize?: number;
  maxImages?: number;
  maxImageTotalSize?: number;
  multiple?: boolean;
  largePasteCharacterThreshold?: number;
  onAttachmentsChange?: (files: readonly PromptInputAttachment[]) => void;
  onError?: (error: PromptInputError) => void;
  onSubmit?: (message: PromptInputMessage, event: SubmitEvent<HTMLFormElement>) => void;
  pastedTextFileName?: string;
  resetKey?: string;
};

export function createPastedTextFile(
  text: string,
  characterThreshold: number,
  fileName: string,
): File | undefined {
  let characterCount = 0;
  // 按 Unicode 字符计数，并在越过阈值时立即返回，避免复制整段大文本。
  for (let offset = 0; offset < text.length;) {
    const codePoint = text.codePointAt(offset);
    if (codePoint === undefined) {
      break;
    }
    offset += codePoint > 0xffff ? 2 : 1;
    characterCount += 1;
    if (characterCount > characterThreshold) {
      return new File([text], fileName, { type: "text/plain" });
    }
  }
  return undefined;
}

function acceptsFile(file: { name: string; type: string }, accept: string | undefined): boolean {
  if (accept === undefined || accept.trim() === "") {
    return true;
  }
  return accept.split(",").some((value) => {
    const rule = value.trim();
    if (rule.startsWith(".")) {
      return file.name.toLowerCase().endsWith(rule.toLowerCase());
    }
    return rule.endsWith("/*") ? file.type.startsWith(rule.slice(0, -1)) : file.type === rule;
  });
}

function revokePreview(attachment: PromptInputAttachment) {
  if (attachment.previewUrl.startsWith("blob:")) {
    URL.revokeObjectURL(attachment.previewUrl);
  }
}

export function PromptInput({
  attachments,
  children,
  className = "",
  copiedAttachmentUrl,
  disabled = false,
  fileAccept,
  globalDrop = false,
  imageAccept,
  nativeDrop,
  onDropError,
  onCopiedAttachmentError,
  largePasteCharacterThreshold = Number.POSITIVE_INFINITY,
  maxFileTotalSize = Number.POSITIVE_INFINITY,
  maxFileSize = Number.POSITIVE_INFINITY,
  maxTextSize = maxFileSize,
  maxImageSize = Number.POSITIVE_INFINITY,
  maxImages = Number.POSITIVE_INFINITY,
  maxImageTotalSize = Number.POSITIVE_INFINITY,
  multiple = false,
  onAttachmentsChange,
  onError,
  onPaste,
  onPasteCapture,
  onSubmit,
  pastedTextFileName = "Pasted text.txt",
  resetKey,
  ...props
}: PromptInputProps) {
  const { t } = useAgentTranslation();
  const formRef = useRef<HTMLFormElement>(null);
  const reveal = useRevealSplitComposer();
  const [internalFiles, setInternalFiles] = useState<PromptInputAttachment[]>([]);
  const [restoringAttachments, setRestoringAttachments] = useState(false);
  const attachmentRestoreRef = useRef<{ controller: AbortController; done: Promise<void> } | null>(
    null,
  );
  const files = attachments ?? internalFiles;
  const filesRef = useRef(files);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const controlledRef = useRef(attachments !== undefined);
  const previousResetKeyRef = useRef(resetKey);
  filesRef.current = files;
  controlledRef.current = attachments !== undefined;

  const updateFiles = (
    update: (current: readonly PromptInputAttachment[]) => readonly PromptInputAttachment[],
  ) => {
    if (attachments !== undefined) {
      const next = update(filesRef.current);
      filesRef.current = next;
      onAttachmentsChange?.(next);
      return;
    }
    setInternalFiles((current) => [...update(current)]);
  };

  const addFiles = (
    incoming: readonly (
      File | PromptInputAttachment | Pick<BrowserPromptInputAttachment, "file" | "kind">
    )[],
  ) => {
    updateFiles((current) => {
      if (disabled) {
        return current;
      }
      const accepted: PromptInputAttachment[] = [];
      let imageCount = current.filter((file) => file.kind === "image").length;
      let imageBytes = current.reduce(
        (total, file) => total + (file.kind === "image" ? file.size : 0),
        0,
      );
      let fileBytes = current.reduce(
        (total, file) => total + (file.kind === "image" ? 0 : file.size),
        0,
      );

      // 逐个校验后再占用容量，避免一个非法文件挤掉后续合法文件。
      for (const candidate of incoming) {
        const entry =
          candidate instanceof File
            ? {
                file: candidate,
                kind: acceptsFile(candidate, imageAccept) ? ("image" as const) : ("file" as const),
              }
            : candidate;
        const imported = "source" in entry;
        if (imported && current.some((item) => item.id === entry.id)) continue;
        const file = imported
          ? { name: entry.name, type: entry.mediaType, size: entry.size }
          : entry.file;
        const { kind } = entry;
        /* 原生导入与浏览器文件共用同一容量和类型校验。 */
        const acceptedByType =
          kind === "text" ||
          (kind === "image" ? acceptsFile(file, imageAccept) : acceptsFile(file, fileAccept));
        if (!acceptedByType) {
          onError?.({
            code: "invalid_file_type",
            message: t("agentComponents.invalidFileType", { name: file.name }),
          });
          continue;
        }
        if (kind !== "image" && file.size > (kind === "text" ? maxTextSize : maxFileSize)) {
          onError?.({
            code: "file_too_large",
            message: t("agentComponents.fileTooLarge", { name: file.name }),
          });
          continue;
        }
        if (kind === "image" && file.size > maxImageSize) {
          onError?.({
            code: "file_too_large",
            message: t("agentComponents.fileTooLarge", { name: file.name }),
          });
          continue;
        }
        if (kind === "image" && imageCount >= maxImages) {
          onError?.({
            code: "too_many_images",
            message: t("agentComponents.tooManyImages", { count: maxImages }),
          });
          continue;
        }
        if (kind === "image" && imageBytes + file.size > maxImageTotalSize) {
          onError?.({
            code: "total_size_exceeded",
            message: t("agentComponents.totalImageSizeExceeded"),
          });
          continue;
        }
        if (kind !== "image" && fileBytes + file.size > maxFileTotalSize) {
          onError?.({
            code: "total_size_exceeded",
            message: t("agentComponents.totalAttachmentSizeExceeded"),
          });
          continue;
        }
        accepted.push(
          imported
            ? entry
            : {
                ...(kind === "image" ? { detail: "auto" as const } : {}),
                file: entry.file,
                id: createUuid(),
                kind,
                mediaType: file.type,
                name: file.name,
                previewUrl: URL.createObjectURL(entry.file),
                size: file.size,
                source: "browser",
              },
        );
        if (kind === "image") {
          imageCount += 1;
          imageBytes += file.size;
        } else {
          fileBytes += file.size;
        }
        if (!multiple) {
          break;
        }
      }
      return [...current, ...accepted];
    });
  };

  const addRestoredFiles = useStableCallback(addFiles);
  const cancelRestore = useStableCallback(() => {
    attachmentRestoreRef.current?.controller.abort();
    attachmentRestoreRef.current = null;
    setRestoringAttachments(false);
  });
  useLayoutEffect(() => cancelRestore, [cancelRestore, disabled, resetKey]);

  const clear = useStableCallback(() => {
    cancelRestore();
    updateFiles((current) => {
      current.forEach(revokePreview);
      return [];
    });
  });

  const openFilePicker = useStableCallback((kind: PromptInputAttachmentKind) => {
    (kind === "image" ? imageInputRef : fileInputRef).current?.click();
  });

  useLayoutEffect(() => {
    if (previousResetKeyRef.current === resetKey) {
      return;
    }
    previousResetKeyRef.current = resetKey;
    // 外层业务作用域变化时清空附件，但保留表单和编辑器 DOM，避免中断原生输入法上下文。
    if (attachments === undefined) {
      clear();
    }
  }, [attachments, clear, resetKey]);

  const remove = useStableCallback((id: string) => {
    updateFiles((current) => {
      const removed = current.find((file) => file.id === id);
      if (removed !== undefined) {
        revokePreview(removed);
      }
      return current.filter((file) => file.id !== id);
    });
  });

  useEffect(
    () => () => {
      if (!controlledRef.current) {
        filesRef.current.forEach(revokePreview);
      }
    },
    [],
  );

  useEffect(() => {
    if (attachments === undefined) {
      onAttachmentsChange?.(internalFiles);
    }
  }, [attachments, internalFiles, onAttachmentsChange]);

  usePromptInputDrop({
    formRef,
    enabled: globalDrop,
    disabled,
    resetKey,
    nativeDrop,
    addFiles,
    onError: onDropError,
    reveal,
  });

  const context = useMemo<PromptInputAttachmentsContextValue>(
    () => ({
      cancelRestore,
      clear,
      disabled,
      files,
      openFilePicker,
      remove,
      restoringAttachments,
    }),
    [cancelRestore, clear, disabled, files, openFilePicker, remove, restoringAttachments],
  );

  const handleFileSelection = (input: HTMLInputElement) => {
    const selectedFiles = input.files;
    if (selectedFiles !== null && selectedFiles.length > 0) {
      addFiles([...selectedFiles]);
    }
    // 清空原生控件，确保用户删除附件后仍可重新选择同一个文件。
    input.value = "";
  };

  return (
    <PromptInputAttachmentsContext.Provider value={context}>
      <form
        {...props}
        ref={formRef}
        aria-busy={restoringAttachments || props["aria-busy"]}
        className={`overflow-visible rounded-surface border border-separator bg-raised shadow-floating transition-[border-color,box-shadow] duration-200 ease-(--ui-ease-out) motion-reduce:transition-none hover:border-separator-strong data-[drag-active=true]:border-brand ${className}`}
        data-prompt-input=""
        onPasteCapture={(event) => {
          onPasteCapture?.(event);
          if (disabled || event.defaultPrevented || event.clipboardData.files.length > 0) {
            return;
          }
          const text = event.clipboardData.getData("text/plain");
          if (copiedAttachmentUrl !== undefined && event.target instanceof HTMLTextAreaElement) {
            const message = decodeMessageClipboard(text);
            if (message !== undefined) {
              event.preventDefault();
              if (event.target.disabled || event.target.readOnly) return;
              const previous = attachmentRestoreRef.current;
              const controller = previous?.controller ?? new AbortController();
              setRestoringAttachments(true);
              // 正文立即插入光标处。连续粘贴只排队读取附件，共享同一取消信号，最后一批完成才解锁提交。
              const restore = async () => {
                if (previous) await previous.done;
                controller.signal.throwIfAborted();
                const files = await readCopiedAttachments(
                  message,
                  copiedAttachmentUrl,
                  controller.signal,
                  filesRef.current,
                );
                if (controller.signal.aborted) return;
                if (files.length) addRestoredFiles(files);
                const missing = message.attachments.length - files.length;
                if (missing) onCopiedAttachmentError?.(missing);
              };
              const done = restore()
                .catch(() => {
                  if (!controller.signal.aborted)
                    onCopiedAttachmentError?.(message.attachments.length);
                })
                .finally(() => {
                  if (attachmentRestoreRef.current?.done === done) {
                    attachmentRestoreRef.current = null;
                    setRestoringAttachments(false);
                  }
                });
              attachmentRestoreRef.current = { controller, done };
              const input = event.target;
              if (message.text !== "") {
                input.setRangeText(message.text, input.selectionStart, input.selectionEnd, "end");
                input.dispatchEvent(
                  new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }),
                );
              }
              return;
            }
          }
          const pastedTextFile = createPastedTextFile(
            text,
            largePasteCharacterThreshold,
            pastedTextFileName,
          );
          if (pastedTextFile !== undefined) {
            // capture 阶段先阻止编辑器写入全文，再交给统一附件约束处理。
            event.preventDefault();
            // File 已有 UTF-8 字节数，只测量短文件名和当前正文。超出内联额度时复用普通文件上传。
            const encoder = new TextEncoder();
            const message = new FormData(event.currentTarget).get("message");
            let used = typeof message === "string" ? encoder.encode(message).length : 0;
            for (const entry of filesRef.current) {
              if (entry.kind === "text") used += entry.size + encoder.encode(entry.name).length;
            }
            if (
              used + pastedTextFile.size + encoder.encode(pastedTextFile.name).length >
              maxTextSize
            ) {
              const file = new File([pastedTextFile], t("agentComponents.pasteAsFile"), {
                type: pastedTextFile.type,
              });
              addFiles([{ file, kind: "file" }]);
            } else {
              addFiles([{ file: pastedTextFile, kind: "text" }]);
            }
          }
        }}
        onPaste={(event) => {
          onPaste?.(event);
          if (disabled || event.defaultPrevented) {
            return;
          }
          const pastedFiles = [...event.clipboardData.files];
          if (pastedFiles.length > 0) {
            // 图片由附件预览承载，取消 contenteditable 默认插入，避免正文重复显示。
            event.preventDefault();
            addFiles(pastedFiles);
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (attachmentRestoreRef.current !== null) return;
          const formData = new FormData(event.currentTarget);
          const value = formData.get("message");
          onSubmit?.({ files, text: typeof value === "string" ? value : "" }, event);
        }}
      >
        <input
          {...(fileAccept === undefined ? {} : { accept: fileAccept })}
          data-prompt-input-picker="file"
          disabled={disabled}
          hidden
          multiple={multiple}
          onChange={(event) => {
            handleFileSelection(event.currentTarget);
          }}
          ref={fileInputRef}
          type="file"
        />
        <input
          {...(imageAccept === undefined ? {} : { accept: imageAccept })}
          data-prompt-input-picker="image"
          disabled={disabled}
          hidden
          multiple={multiple}
          onChange={(event) => {
            handleFileSelection(event.currentTarget);
          }}
          ref={imageInputRef}
          type="file"
        />
        <InputGroup className="flex-col items-stretch border-0 bg-transparent shadow-none">
          {children}
        </InputGroup>
      </form>
    </PromptInputAttachmentsContext.Provider>
  );
}

export * from "./prompt-input-context.js";
export * from "./prompt-input-controls.js";

export type { NativeAttachmentDrop, NativeAttachmentDropEvent } from "./prompt-input-drop.js";
