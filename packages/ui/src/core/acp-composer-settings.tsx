import type { AgentEngine } from "@codexly/protocol";
import { createContext, useContext, useEffect } from "react";

/** 宿主注入 ACP 设置导航，避免共享选择器依赖具体应用路由。 */
export const AcpComposerSettingsContext = createContext<(() => void) | undefined>(undefined);

export const AcpSetupSettingsContext = createContext<(() => boolean) | undefined>(undefined);

/** 首次引导可能早于项目路由加载，交给就绪后的工作台消费一次。 */
export function useOpenAcpSetupSettings(open: () => void) {
  const takeRequest = useContext(AcpSetupSettingsContext);
  useEffect(() => {
    if (takeRequest?.()) open();
  }, [takeRequest, open]);
}

export type AcpAgentUpdateRequest = Readonly<{ engine: AgentEngine; installedVersion: string }>;

export const AcpAgentUpdateContext = createContext<
  | Readonly<{
      request: AcpAgentUpdateRequest | undefined;
      consume: (request: AcpAgentUpdateRequest) => void;
    }>
  | undefined
>(undefined);

export function useAcpAgentUpdateRequest() {
  return useContext(AcpAgentUpdateContext);
}
