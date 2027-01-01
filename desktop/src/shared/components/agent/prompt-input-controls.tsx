import * as Shared from "@codexly/ui/agent/prompt-input-controls";
import { withAgentLocale } from "@codexly/workbench/views/with-agent-locale";
export const PromptInputCommand = /* @__PURE__ */ withAgentLocale(Shared.PromptInputCommand);
export const PromptInputCommandList = /* @__PURE__ */ withAgentLocale(Shared.PromptInputCommandList);
export const PromptInputCommandGroup = /* @__PURE__ */ withAgentLocale(Shared.PromptInputCommandGroup);
export const PromptInputCommandItem = /* @__PURE__ */ withAgentLocale(Shared.PromptInputCommandItem);
export const PromptInputCommandEmpty = /* @__PURE__ */ withAgentLocale(Shared.PromptInputCommandEmpty);
export const PromptInputBody = /* @__PURE__ */ withAgentLocale(Shared.PromptInputBody);
export const PromptInputHeader = /* @__PURE__ */ withAgentLocale(Shared.PromptInputHeader);
export const PromptInputFooter = /* @__PURE__ */ withAgentLocale(Shared.PromptInputFooter);
export const PromptInputTools = /* @__PURE__ */ withAgentLocale(Shared.PromptInputTools);
const AddAttachments = /* @__PURE__ */ withAgentLocale(Shared.PromptInputActionAddAttachments);
export function PromptInputActionAddAttachments(props: React.ComponentProps<typeof AddAttachments>) { return <AddAttachments {...props} pickerSource="host" />; }
export const PromptInputButton = /* @__PURE__ */ withAgentLocale(Shared.PromptInputButton);
export const PromptInputSelect = /* @__PURE__ */ withAgentLocale(Shared.PromptInputSelect);
export const PromptInputSubmit = /* @__PURE__ */ withAgentLocale(Shared.PromptInputSubmit);
export const PromptInputTextarea = /* @__PURE__ */ withAgentLocale(Shared.PromptInputTextarea);
