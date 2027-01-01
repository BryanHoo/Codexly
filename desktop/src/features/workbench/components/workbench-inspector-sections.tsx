import { SubagentSection as SharedSubagentSection } from "@codexly/ui/agent/subagent-group";
import { withAgentLocale } from "@codexly/workbench/views/with-agent-locale";

export { InspectorSection } from "@codexly/ui/core/inspector-section";
export const SubagentSection = /* @__PURE__ */ withAgentLocale(SharedSubagentSection);
