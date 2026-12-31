import { lazy, Suspense, type ComponentProps } from "react";
import { AgentLocaleProvider, type AgentTranslate } from "../agent/locale.js";
import type { PromptInputAttachment } from "../agent/prompt-input-context.js";
import { useStableCallback } from "./use-stable-callback.js";

// 首次打开附件选择器才加载目录树和导航控件。各端的文件筛选和导入权限均由后台决定。
const HostAttachmentPickerDialog = lazy(() =>
  import("./host-attachment-picker-dialog.js").then(({ HostAttachmentPickerDialog: Dialog }) => ({
    default: Dialog,
  })),
);
type DialogProps = ComponentProps<typeof HostAttachmentPickerDialog>;
type Props = Pick<DialogProps, "client" | "projectId" | "t" | "onError"> & {
  translate: AgentTranslate;
  onSuccess: (result: { result: "attachment" }) => void;
  session: {
    routeScope: string;
    draftInputDisabled: boolean;
    attachmentPickerKind: DialogProps["kind"] | undefined;
    attachments: readonly PromptInputAttachment[];
    handleAttachmentsChange: (files: readonly PromptInputAttachment[]) => void;
    setAttachmentPickerKind: (kind: undefined) => void;
    composerController: { isCurrentScope: (scope: string) => boolean };
  };
};
export function ComposerAttachmentPicker({ session, translate, onSuccess, ...props }: Props) {
  const { attachmentPickerKind: kind, routeScope } = session;
  const add = useStableCallback((scope: string, attachment: PromptInputAttachment) => {
    // 导入期间可能已切换任务，或其他附件刚完成上传。按当前作用域合并，防止写错草稿。
    if (!session.composerController.isCurrentScope(scope) || session.draftInputDisabled) return;
    session.handleAttachmentsChange([...session.attachments, attachment]);
    session.setAttachmentPickerKind(undefined);
    onSuccess({ result: "attachment" });
  });
  if (kind === undefined || session.draftInputDisabled) return null;
  return (
    <Suspense fallback={null}>
      <AgentLocaleProvider translate={translate}>
        <HostAttachmentPickerDialog
          {...props}
          kind={kind}
          onClose={() => {
            session.setAttachmentPickerKind(undefined);
          }}
          onAdd={(attachment) => {
            add(routeScope, attachment);
          }}
        />
      </AgentLocaleProvider>
    </Suspense>
  );
}
