import * as Shared from "@codexly/ui/agent/context";
import { withAgentLocale } from "./with-agent-locale.js";
import i18n from "i18next";
export * from "@codexly/ui/agent/context";

export const ContextTrigger = /* @__PURE__ */ withAgentLocale(Shared.ContextTrigger);
export const ContextContentHeader = /* @__PURE__ */ withAgentLocale(Shared.ContextContentHeader);
export function formatContextUsage(usage: Parameters<typeof Shared.formatContextUsage>[0]) {
  return Shared.formatContextUsage(usage, (key, values) =>
    i18n.t(key, { ...values, ns: "conversation" }),
  );
}
