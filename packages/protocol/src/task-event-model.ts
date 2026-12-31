import type { AgentEvent } from "./agent-event.js";
import type { AgentItem, AgentTurn, PendingRequest } from "./project.js";

type ReasoningPayload = Extract<AgentEvent, { type: "reasoning.delta" }>["payload"];
type RebindEvent<Event, Item, Turn, Request, Reasoning> = Event extends {
  type: "turn.started" | "turn.completed";
}
  ? Omit<Event, "payload"> & { payload: { turn: Turn & { items: Item[] } } }
  : Event extends { type: "file_change.updated"; payload: infer Payload }
    ? Omit<Event, "payload"> & {
        payload: Omit<Payload, "changes"> & {
          changes: Item extends { type: "file_change"; changes: infer Changes } ? Changes : never;
        };
      }
    : Event extends { type: "item.started" | "item.completed" }
      ? Omit<Event, "payload"> & { payload: { item: Item } }
      : Event extends {
            type:
              "pending_request.created" | "pending_request.resolved" | "pending_request.expired";
            payload: { request: { status: infer Status } };
          }
        ? Omit<Event, "payload"> & { payload: { request: Request & { status: Status } } }
        : Event extends { type: "reasoning.delta" }
          ? Omit<Event, "payload"> & { payload: Reasoning }
          : Event;

/** 从协议事件派生 Store 的载荷类型，保留事件和状态之间的约束。 */
export type TaskEventModel<
  Item = AgentItem,
  Turn = Omit<AgentTurn, "items">,
  Request = PendingRequest,
  Reasoning = ReasoningPayload,
> = RebindEvent<AgentEvent, Item, Turn, Request, Reasoning>;
