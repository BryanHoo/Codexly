import {
  MessageSourceAttachment as SharedMessageSourceAttachment,
  readSourceAttachment,
  type MessageSourceAttachmentProps,
} from "@codexly/ui/core/message-source-attachment";

import { useTranslation } from "react-i18next";

type Props = Pick<
  MessageSourceAttachmentProps,
  "name" | "size" | "fallback" | "triggerChildren" | "triggerClassName" | "url"
>;

export function MessageSourceAttachment(props: Props) {
  const { t } = useTranslation(["conversation", "workbench"]);
  return (
    <SharedMessageSourceAttachment
      {...props}
      labels={{
        previous: t("timeline.previousPage", { ns: "conversation" }),
        next: t("timeline.nextPage", { ns: "conversation" }),
        open: t("timeline.openAttachment", { name: props.name, ns: "conversation" }),
        close: t("projectDialog.closeSource", { ns: "workbench" }),
        loading: t("projectDialog.loadingSource", { ns: "workbench" }),
        error: t("projectDialog.loadSourceError", { ns: "workbench" }),
        copy: t("agentComponents.copyCode", { ns: "conversation" }),
        copied: t("agentComponents.copiedCode", { ns: "conversation" }),
      }}
      readSource={readSourceAttachment}
    />
  );
}
