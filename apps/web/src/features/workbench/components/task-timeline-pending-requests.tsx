import { SubagentRequest } from "@codexly/ui/agent/subagent-group";
import { acpQuestionDismissals } from "./mcp-elicitation-request.js";
import { isVisibleElicitationStatus } from "@codexly/ui/core/elicitation-request";
import type { PendingRequest } from "@codexly/protocol";
import { useStore } from "zustand";
import type { TaskStore } from "../../conversation/runtime/task-store.js";
import { PendingRequestCard, type PendingRequestResolution } from "./pending-request.js";

export function StorePendingRequestList({
  connected,
  onResolvePendingRequest,
  store,
}: Readonly<{
  connected: boolean;
  onResolvePendingRequest: (
    request: PendingRequest,
    resolution: PendingRequestResolution,
    idempotencyKey: string,
  ) => Promise<void>;
  store: TaskStore;
}>) {
  const hasDismissed = acpQuestionDismissals.useHasDismissed();
  const pendingRequestIds = useStore(store, (state) => state.pendingRequestIds);
  const pendingRequestsById = useStore(store, (state) => state.pendingRequestsById);
  const latestTurnId = useStore(store, (state) => state.turnIds.at(-1));
  const visiblePendingRequests = pendingRequestIds.flatMap((requestId) => {
    const request = pendingRequestsById[requestId];
    return request === undefined ||
      hasDismissed(request) ||
      (request.status === "resolved" && !isVisibleElicitationStatus(request, latestTurnId))
      ? []
      : [request];
  });
  const firstPendingIndex = visiblePendingRequests.findIndex(
    (request) => request.status === "pending",
  );

  return visiblePendingRequests.map((request, index) => (
    <SubagentRequest key={request.requestId} request={request}>
      <PendingRequestCard
        interactive={connected && request.status === "pending" && index === firstPendingIndex}
        onResolve={onResolvePendingRequest}
        request={request}
      />
    </SubagentRequest>
  ));
}
