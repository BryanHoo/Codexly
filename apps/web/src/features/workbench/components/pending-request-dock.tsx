import { acpQuestionDismissals } from "./mcp-elicitation-request.js";
import { isVisibleElicitationStatus } from "@codexly/ui/core/elicitation-request";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { TaskStore } from "../../conversation/runtime/task-store.js";
import type { PendingRequestResolveHandler } from "./pending-request-resolution.js";
import { StorePendingRequestList } from "./task-timeline-pending-requests.js";

/** 活动工作台的交互卡片固定在输入框上方，仅订阅请求状态，不跟随消息 Token 更新。 */
export function PendingRequestDock(
  props: Readonly<{
    store: TaskStore | undefined;
    connected: boolean;
    onResolve: PendingRequestResolveHandler;
  }>,
) {
  return props.store === undefined ? null : (
    <PendingRequestDockContent {...props} store={props.store} />
  );
}

function PendingRequestDockContent({
  store,
  connected,
  onResolve,
}: Readonly<{
  store: TaskStore;
  connected: boolean;
  onResolve: PendingRequestResolveHandler;
}>) {
  const hasDismissed = acpQuestionDismissals.useHasDismissed();
  const [ids, byId, latestTurnId] = useStore(
    store,
    useShallow(
      (state) =>
        [state.pendingRequestIds, state.pendingRequestsById, state.turnIds.at(-1)] as const,
    ),
  );
  const visible = ids.some((id) => {
    const request = byId[id];
    return (
      request !== undefined &&
      !hasDismissed(request) &&
      (request.status !== "resolved" || isVisibleElicitationStatus(request, latestTurnId))
    );
  });
  if (!visible) return null;
  return (
    <div
      data-slot="pending-request-dock"
      className="min-h-0 shrink-0 bg-content px-1 pb-2 max-[360px]:px-0 sm:px-5"
    >
      <div className="mx-auto max-h-[min(44vh,28rem)] w-full max-w-content space-y-2 overflow-y-auto overscroll-contain">
        <StorePendingRequestList
          connected={connected}
          store={store}
          onResolvePendingRequest={onResolve}
        />
      </div>
    </div>
  );
}
