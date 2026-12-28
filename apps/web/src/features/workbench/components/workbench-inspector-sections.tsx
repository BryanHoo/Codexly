import { SubagentSection as SharedSubagentSection } from "@codexly/ui/agent/subagent-group";
import { withAgentLocale } from "../../../shared/components/agent/with-agent-locale.js";

export { InspectorSection } from "@codexly/ui/core/inspector-section";
export const SubagentSection = /* @__PURE__ */ withAgentLocale(SharedSubagentSection);
