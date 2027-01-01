import type { AgentEngine } from "@codexly/protocol";
import { createContext, useContext, useEffect } from "react";

/** 宿主注入 ACP 设置导航，避免共享选择器依赖具体应用路由。 */
export const AcpComposerSettingsContext = createContext<(() => void) | undefined>(undefined);

export const AcpSetupSettingsContext = createContext<
  { engine: AgentEngine; consume: () => void } | undefined
>(undefined);

/** 首次引导可能早于项目路由加载，工作台负责导航，等配置面板挂载后再消费所选助手。 */
export function useOpenAcpSetupSettings(open: () => void) {
  const request = useContext(AcpSetupSettingsContext);
  useEffect(() => {
    if (request) open();
  }, [request, open]);
}
