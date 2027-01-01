import { useTranslation } from "react-i18next";
import {
  CodeBlockCopyButton as SharedCodeBlockCopyButton,
  type CodeBlockCopyButtonProps as SharedCodeBlockCopyButtonProps,
} from "@codexly/ui/agent/code-block";

export * from "@codexly/ui/agent/code-block";
export type CodeBlockCopyButtonProps = Omit<SharedCodeBlockCopyButtonProps, "labels">;

export function CodeBlockCopyButton(props: CodeBlockCopyButtonProps) {
  const { t } = useTranslation("conversation");
  return (
    <SharedCodeBlockCopyButton
      {...props}
      labels={{ copy: t("agentComponents.copyCode"), copied: t("agentComponents.copiedCode") }}
    />
  );
}
