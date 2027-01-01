import * as Shared from "@codexly/ui/agent/prompt-input";
import { withAgentLocale } from "./with-agent-locale.js";
export * from "@codexly/ui/agent/prompt-input";

export const PromptInput = /* @__PURE__ */ withAgentLocale(Shared.PromptInput);
export const PromptInputActionAddAttachments = /* @__PURE__ */ withAgentLocale(
  Shared.PromptInputActionAddAttachments,
);
