import { lazy, Suspense, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AgentCapabilities } from "@codexly/protocol";
import type { ProductNamePreference } from "@codexly/frontend-core/product-name-preference";
import type { AcpEngineSetupClient } from "./acp-engine-setup-gate.js";
import { Button } from "./button.js";
import { ProductStartup, useProductName } from "./product-brand.js";

const AcpSetup = lazy(() =>
  import("./acp-engine-setup-gate.js").then((module) => ({ default: module.AcpEngineSetupGate })),
);
interface SetupClient extends AcpEngineSetupClient {
  getCapabilities: (options: { signal: AbortSignal }) => Promise<AgentCapabilities>;
}

/** 沿用工作区能力缓存确认宿主可达，Agent 发现统一通过 ACP 目录。 */
export function AgentRuntimeSetupGate({
  client,
  children,
  language,
  brandPreference,
}: Readonly<{
  client: SetupClient;
  children: ReactNode;
  language: string;
  brandPreference: ProductNamePreference;
}>) {
  const name = useProductName(brandPreference);
  const capabilities = useQuery({
    queryKey: ["capabilities"],
    queryFn: ({ signal }) => client.getCapabilities({ signal }),
    retry: false,
  });
  const chinese = language.startsWith("zh");
  // 宿主能力、懒加载和目录判定共用同一等待画面，不增加最短展示时间。
  const loading = <ProductStartup language={language} name={name} />;
  if (capabilities.isError)
    return (
      <div role="alert">
        <p>{chinese ? "无法读取运行时，请重试。" : "Could not load the runtime. Try again."}</p>
        <Button onClick={() => void capabilities.refetch()}>{chinese ? "重试" : "Retry"}</Button>
      </div>
    );
  if (!capabilities.data) return loading;
  return (
    <Suspense fallback={loading}>
      <AcpSetup client={client} language={language} startupFallback={loading}>
        {children}
      </AcpSetup>
    </Suspense>
  );
}
