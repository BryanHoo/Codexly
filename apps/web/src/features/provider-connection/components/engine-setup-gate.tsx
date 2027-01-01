import type { ReactNode } from "react";
import { AgentRuntimeSetupGate } from "@codexly/ui/core/agent-runtime-setup-gate";
import { getCurrentLanguage } from "@codexly/workbench/i18n";
import { codexlyClient } from "../../projects/project-queries.js";
import { productNamePreference } from "@codexly/workbench/product-name-preference";

export function EngineSetupGate({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <AgentRuntimeSetupGate
      brandPreference={productNamePreference}
      client={codexlyClient}
      language={getCurrentLanguage()}
    >
      {children}
    </AgentRuntimeSetupGate>
  );
}
