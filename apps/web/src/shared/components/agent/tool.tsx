import * as Shared from "@codexly/ui/agent/tool";
import { withAgentLocale } from "@codexly/workbench/views/with-agent-locale";
export const Tool = /* @__PURE__ */ withAgentLocale(Shared.Tool);
export const ToolHeader = /* @__PURE__ */ withAgentLocale(Shared.ToolHeader);
export const ToolBody = /* @__PURE__ */ withAgentLocale(Shared.ToolBody);
export const ToolContent = /* @__PURE__ */ withAgentLocale(Shared.ToolContent);
export const ToolInput = /* @__PURE__ */ withAgentLocale(Shared.ToolInput);
export const ToolOutput = /* @__PURE__ */ withAgentLocale(Shared.ToolOutput);
export type { ToolState, ToolInputProps, ToolOutputProps } from "@codexly/ui/agent/tool";
