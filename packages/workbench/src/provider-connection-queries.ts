import type { CodexlyClient } from "@codexly/client";
import type { AgentProviderConnectionStatus } from "@codexly/protocol";
import { queryOptions } from "@tanstack/react-query";

export const providerConnectionQueryKey = ["provider-connection"] as const;

export function providerConnectionRefetchInterval(
  status: AgentProviderConnectionStatus | undefined,
): number | false {
  return status?.state === "pending" ? 1_000 : false;
}

type ProviderConnectionReadClient = Pick<CodexlyClient, "getProviderConnection">;

export function providerConnectionQueryOptions(client: ProviderConnectionReadClient) {
  return queryOptions({
    queryFn: ({ signal }) => client.getProviderConnection({ signal }),
    queryKey: providerConnectionQueryKey,
    refetchInterval: (query) => providerConnectionRefetchInterval(query.state.data),
  });
}
