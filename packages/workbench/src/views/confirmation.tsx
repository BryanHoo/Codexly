import * as Shared from "@codexly/ui/agent/confirmation";
import { withAgentLocale } from "./with-agent-locale.js";
export * from "@codexly/ui/agent/confirmation";

export const Confirmation = /* @__PURE__ */ withAgentLocale(Shared.Confirmation);
export const ConfirmationAccepted = /* @__PURE__ */ withAgentLocale(Shared.ConfirmationAccepted);
export const ConfirmationRejected = /* @__PURE__ */ withAgentLocale(Shared.ConfirmationRejected);
