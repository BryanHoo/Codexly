import { mergeReplyItem } from "./interrupted-replies.js";
import type { TaskEventModel } from "@codexly/protocol";
import {
  applyMessageAliases,
  findMessageAliasKeys,
  inheritMessageAliases,
  resolveMessageAliases,
} from "./message-identity.js";
import { createTaskItemKey, retainPendingRequest } from "./task-state.js";
import { retainTurnItemTimings, recordToolItemTiming } from "./task-event-timing.js";
import type {
  TaskDeltaEvent,
  TaskEventItem,
  TaskEventItemStore,
  TaskEventMetadata,
  TaskEventNotice,
  TaskEventRequest,
  TaskEventState,
  TaskEventTurn,
  TaskReasoningPayload,
} from "./task-event-model.js";

type FileChangeEvent<Item> = Extract<TaskEventModel<Item>, { type: "file_change.updated" }>;

/** SDK 注入实体构造和保留策略，事件分派与身份合并保持唯一实现。 */
export function createTaskEventReducer<
  Item extends TaskEventItem,
  Request extends TaskEventRequest,
  Metadata extends TaskEventMetadata,
  Reasoning extends TaskReasoningPayload,
  Store extends TaskEventItemStore<Item, Reasoning>,
>(options: {
  createItemStore(item: Item): Store;
  createDeltaItem(event: TaskDeltaEvent<Reasoning>): Item | undefined;
  createFileChangeItem(event: FileChangeEvent<Item>): Item;
  retainNotice(
    notices: readonly TaskEventNotice[],
    event: TaskEventNotice,
  ): readonly TaskEventNotice[];
  isPersistentNotice(notice: TaskEventNotice): boolean;
  resolveCompletedTurn(
    current: TaskEventTurn | undefined,
    incoming: TaskEventTurn & { items: Item[] },
  ): TaskEventTurn & { items: Item[] };
}) {
  type State = TaskEventState<Request, Metadata, Store>;
  type Event = TaskEventModel<Item, TaskEventTurn, Request, Reasoning>;

  function replaceTurnItems(
    state: State,
    turnId: string,
    items: readonly Item[],
    changedItemStores: Set<Store>,
  ): Pick<State, "itemKeysByTurnId"> {
    const previousItemIds = state.itemKeysByTurnId[turnId] ?? [];
    const nextItemIds = new Set(items.map((item) => createTaskItemKey(turnId, item.id)));
    for (const itemId of previousItemIds) {
      if (!nextItemIds.has(itemId)) {
        state.itemStoresByKey.delete(itemId);
      }
    }
    for (const item of items) {
      const itemKey = createTaskItemKey(turnId, item.id);
      const itemStore = state.itemStoresByKey.get(itemKey);
      if (itemStore === undefined) {
        state.itemStoresByKey.set(itemKey, options.createItemStore(item));
      } else {
        itemStore.replace(item);
        changedItemStores.add(itemStore);
      }
    }
    return {
      itemKeysByTurnId: {
        ...state.itemKeysByTurnId,
        [turnId]: [...nextItemIds],
      },
    };
  }
  function mergeTerminalTurnItems(
    state: State,
    turnId: string,
    terminalItems: readonly Item[],
    status: TaskEventTurn["status"],
  ): readonly Item[] {
    const currentItems = (state.itemKeysByTurnId[turnId] ?? []).flatMap(
      (key) => state.itemStoresByKey.get(key)?.read() ?? [],
    );
    // 终态摘要可能省略服务端补充的别名，先保留身份再执行原位归并。
    terminalItems = inheritMessageAliases(currentItems, terminalItems);
    const normalizedCurrentItems = resolveMessageAliases(currentItems, terminalItems, turnId);
    const currentItemIds = new Set(normalizedCurrentItems.map((item) => item.id));
    const terminalItemsById = new Map(terminalItems.map((item) => [item.id, item]));
    const terminalItemsBeforeCurrentId = new Map<string, Item[]>();
    let pendingTerminalItems: Item[] = [];
    for (const terminalItem of terminalItems) {
      if (!currentItemIds.has(terminalItem.id)) {
        pendingTerminalItems.push(terminalItem);
        continue;
      }
      if (pendingTerminalItems.length > 0) {
        terminalItemsBeforeCurrentId.set(terminalItem.id, pendingTerminalItems);
        pendingTerminalItems = [];
      }
    }

    // 已展示 Item 不移动；终态新增 Item 依照下一个共同实体插入，兼顾两条有序序列。
    return [
      ...normalizedCurrentItems.flatMap((item) => [
        ...(terminalItemsBeforeCurrentId.get(item.id) ?? []),
        mergeReplyItem(status, item, terminalItemsById.get(item.id)),
      ]),
      ...pendingTerminalItems,
    ];
  }

  function applyAcceptedEvent(
    state: State,
    event: Event,
    changedItemStores: Set<Store>,
  ): Partial<State> {
    const snapshotMetadata = state.snapshotMetadata;
    if (snapshotMetadata === null) return {};
    const checkpoint = { sequence: event.sequence, sessionId: event.sessionId };
    const updated = () => ({
      checkpoint,
      snapshotMetadata: { ...snapshotMetadata, updatedAt: event.timestamp },
    });
    switch (event.type) {
      case "message.skills_updated": {
        const store = state.itemStoresByKey.get(createTaskItemKey(event.turnId, event.itemId));
        const item = store?.read();
        if (store && item?.type === "message" && item.role === "user") {
          // 回放旧技能事件只补丁正文和技能，保留原附件、消息身份和时间线位置。
          store.replace({ ...item, ...event.payload });
          changedItemStores.add(store);
        }
        return updated();
      }
      case "acp.write_access.updated":
        return {
          checkpoint,
          snapshotMetadata: { ...snapshotMetadata, writeAccess: event.payload.access },
        };
      case "acp.session.updated":
        // 设置与命令采用 agent 的完整权威状态，只更新元数据，不读取消息或重建历史。
        return {
          checkpoint,
          snapshotMetadata: {
            ...snapshotMetadata,
            acpSession: event.payload.state,
            ...(event.payload.state.goal === undefined ? {} : { goal: event.payload.state.goal }),
          },
        };
      case "project.git_metadata_changed":
        return {};
      case "acp.background.updated": {
        const current = state.turnsById[event.turnId];
        // 后台段只更新自己的时间线元数据，不能改变主回合的运行状态或触发队列。
        return {
          checkpoint,
          turnIds: current ? state.turnIds : [...state.turnIds, event.turnId],
          turnsById: {
            ...state.turnsById,
            [event.turnId]: {
              ...current,
              id: event.turnId,
              status: "completed",
              error: null,
              forkable: false,
              acpBackground: true,
              ...event.payload,
            },
          },
        };
      }
      case "turn.started": {
        const { items, ...normalizedTurn } = event.payload.turn;
        return {
          checkpoint,
          // 提交响应可能先于空启动事件到达；保留已经可见的实体及订阅身份。
          ...(items.length === 0 && state.turnsById[event.turnId] !== undefined
            ? {}
            : replaceTurnItems(state, event.turnId, items, changedItemStores)),
          snapshotMetadata: {
            ...snapshotMetadata,
            status: "running",
            updatedAt: event.timestamp,
          },
          itemStructureRevision: state.itemStructureRevision + 1,
          turnIds: [...state.turnIds.filter((turnId) => turnId !== event.turnId), event.turnId],
          turnsById: {
            ...state.turnsById,
            [event.turnId]: retainTurnItemTimings(
              state.turnsById[event.turnId],
              normalizedTurn,
              event,
            ),
          },
        };
      }
      case "message.delta":
      case "plan.delta":
      case "compaction.summary_delta":
      case "reasoning.delta":
      case "command.output_delta": {
        const currentTurn = state.turnsById[event.turnId];
        if (currentTurn === undefined) {
          return updated();
        }
        // 新输出证明可重试故障已经恢复；已失败 Turn 的确认错误继续保留。
        const turnsById =
          event.type !== "compaction.summary_delta" &&
          currentTurn.status === "running" &&
          currentTurn.error !== null
            ? { ...state.turnsById, [event.turnId]: { ...currentTurn, error: null } }
            : state.turnsById;
        const itemKey = createTaskItemKey(event.turnId, event.itemId);
        const currentItemStore = state.itemStoresByKey.get(itemKey);
        if (currentItemStore !== undefined) {
          if (currentItemStore.appendDelta(event)) {
            changedItemStores.add(currentItemStore);
          }
          return {
            checkpoint,
            snapshotMetadata: { ...snapshotMetadata, updatedAt: event.timestamp },
            turnsById,
          };
        }
        const createdItem = options.createDeltaItem(event);
        if (createdItem === undefined) {
          return { checkpoint };
        }
        const createdItemStore = options.createItemStore(createdItem);
        createdItemStore.appendDelta(event);
        state.itemStoresByKey.set(itemKey, createdItemStore);
        changedItemStores.add(createdItemStore);
        return {
          checkpoint,
          itemKeysByTurnId: {
            ...state.itemKeysByTurnId,
            [event.turnId]: [...(state.itemKeysByTurnId[event.turnId] ?? []), itemKey],
          },
          itemStructureRevision: state.itemStructureRevision + 1,
          snapshotMetadata: { ...snapshotMetadata, updatedAt: event.timestamp },
          turnsById,
        };
      }
      case "tool.progress": {
        const itemKey = createTaskItemKey(event.turnId, event.itemId);
        const currentItemStore = state.itemStoresByKey.get(itemKey);
        if (currentItemStore === undefined) {
          return updated();
        }
        const currentItem = currentItemStore.read();
        if (currentItem.type !== "tool") {
          return { checkpoint };
        }
        currentItemStore.replace({ ...currentItem, progress: event.payload.message });
        changedItemStores.add(currentItemStore);
        return updated();
      }
      case "file_change.updated": {
        const itemKey = createTaskItemKey(event.turnId, event.itemId);
        const currentItemStore = state.itemStoresByKey.get(itemKey);
        if (currentItemStore !== undefined) {
          const currentItem = currentItemStore.read();
          if (currentItem.type !== "file_change") {
            return { checkpoint };
          }
          currentItemStore.replace({
            ...currentItem,
            changes: event.payload.changes,
            status: "running",
          });
          changedItemStores.add(currentItemStore);
          return updated();
        }
        if (state.turnsById[event.turnId] === undefined) {
          return { checkpoint };
        }
        const createdItemStore = options.createItemStore(options.createFileChangeItem(event));
        state.itemStoresByKey.set(itemKey, createdItemStore);
        changedItemStores.add(createdItemStore);
        return {
          checkpoint,
          itemKeysByTurnId: {
            ...state.itemKeysByTurnId,
            [event.turnId]: [...(state.itemKeysByTurnId[event.turnId] ?? []), itemKey],
          },
          itemStructureRevision: state.itemStructureRevision + 1,
          snapshotMetadata: { ...snapshotMetadata, updatedAt: event.timestamp },
        };
      }
      case "task.notice": {
        return {
          checkpoint,
          notices: options.retainNotice(state.notices, event),
          // ACP 通知只用于呈现，不改变会话的更新时间或运行状态。
          ...(event.payload.code === "acp_notice"
            ? {}
            : { snapshotMetadata: { ...snapshotMetadata, updatedAt: event.timestamp } }),
        };
      }
      case "mcp_server.status_updated":
        // MCP 清单由独立 Query 持有；Task Store 只推进统一事件 checkpoint。
        return { checkpoint };
      case "goal.updated":
        return {
          checkpoint,
          snapshotMetadata: {
            ...snapshotMetadata,
            goal: event.payload.goal,
            updatedAt: event.timestamp,
          },
        };
      case "goal.cleared":
        return {
          checkpoint,
          snapshotMetadata: { ...snapshotMetadata, goal: null, updatedAt: event.timestamp },
        };
      case "queue.changed":
        // 队列由独立 Query 持有；通知只负责推进 checkpoint 并触发精确失效。
        return { checkpoint };
      case "task.status_updated":
        return {
          checkpoint,
          snapshotMetadata: {
            ...snapshotMetadata,
            status: event.payload.status,
            updatedAt: event.timestamp,
          },
        };
      case "task.metadata_changed":
        // 标题是元数据补丁，直接更新展示，不重新水合聊天正文。
        return {
          checkpoint,
          snapshotMetadata: {
            ...snapshotMetadata,
            ...(event.payload.title === undefined ? {} : { title: event.payload.title }),
          },
        };
      case "skills.changed":
      case "task.removed":
        // Project 级缓存由 Runtime 回调同步，Task Store 只推进 checkpoint。
        return { checkpoint };
      case "item.started":
      case "item.completed": {
        const currentTurn = state.turnsById[event.turnId];
        if (currentTurn === undefined) {
          return updated();
        }
        const itemKey = createTaskItemKey(event.turnId, event.itemId);
        const currentItemStore = state.itemStoresByKey.get(itemKey);
        // 迟到事件可能以旧别名作为主 ID；先继承所有已确认身份，再原位替换。
        const knownItems = findMessageAliasKeys(state, event.turnId, event.payload.item).flatMap(
          (key) => state.itemStoresByKey.get(key)?.peek() ?? [],
        );
        const item =
          inheritMessageAliases(knownItems, [event.payload.item])[0] ?? event.payload.item;
        const currentItemIds = applyMessageAliases(state, event.turnId, item);
        const itemAlreadyExists = currentItemIds.includes(itemKey);
        const submittedUserItemId = `submitted-user-${event.turnId}`;
        const submittedUserItemKey = createTaskItemKey(event.turnId, submittedUserItemId);
        const replacesSubmittedUserItem =
          event.payload.item.type === "message" &&
          event.payload.item.role === "user" &&
          currentItemIds.includes(submittedUserItemKey);
        // 相同键的权威替换也可能改变角色、阶段与完成态聚合；只使所属回合失效。
        // 文本 Delta 仍走独立分支，不复制键数组或唤醒历史回合。
        const nextItemIds = replacesSubmittedUserItem
          ? currentItemIds.flatMap((candidateKey) =>
              candidateKey === itemKey
                ? []
                : candidateKey === submittedUserItemKey
                  ? itemKey
                  : candidateKey,
            )
          : itemAlreadyExists
            ? [...currentItemIds]
            : [...currentItemIds, itemKey];
        // 权威用户项原位接管提交占位，不能移动到已经到达的助手回复之后。
        if (replacesSubmittedUserItem) {
          state.itemStoresByKey.delete(submittedUserItemKey);
        }
        if (currentItemStore === undefined) {
          state.itemStoresByKey.set(itemKey, options.createItemStore(item));
        } else {
          currentItemStore.replace(item);
          changedItemStores.add(currentItemStore);
        }
        const timedTurn = recordToolItemTiming(currentTurn, event);
        return {
          checkpoint,
          itemKeysByTurnId: { ...state.itemKeysByTurnId, [event.turnId]: nextItemIds },
          itemStructureRevision: state.itemStructureRevision + 1,
          snapshotMetadata: { ...snapshotMetadata, updatedAt: event.timestamp },
          ...(timedTurn === currentTurn
            ? {}
            : { turnsById: { ...state.turnsById, [event.turnId]: timedTurn } }),
        };
      }
      case "turn.completed": {
        const currentTurn = state.turnsById[event.turnId];
        const completedTurn = options.resolveCompletedTurn(currentTurn, event.payload.turn);
        const { items, ...normalizedTurn } = completedTurn;
        const merged = mergeTerminalTurnItems(state, event.turnId, items, completedTurn.status);
        return {
          checkpoint,
          ...(currentTurn === undefined
            ? {}
            : replaceTurnItems(state, event.turnId, merged, changedItemStores)),
          // CodeFree O 会把同一失败同时作为公告和请求错误返回。保留带补充说明的公告及其他会话警告。
          notices: state.notices.filter((notice) => {
            if (!options.isPersistentNotice(notice)) return false;
            const { code, severity, message, description } = notice.payload;
            if (!currentTurn || completedTurn.status !== "failed") return true;
            return (
              code !== "acp_notice" ||
              severity !== "error" ||
              !!description ||
              message !== completedTurn.error
            );
          }),
          snapshotMetadata: {
            ...snapshotMetadata,
            status: completedTurn.status === "failed" ? "failed" : "idle",
            updatedAt: event.timestamp,
          },
          itemStructureRevision: state.itemStructureRevision + 1,
          turnsById:
            currentTurn === undefined
              ? state.turnsById
              : {
                  ...state.turnsById,
                  // 终态通知不携带历史过程入口，保留恢复摘要时登记的独立游标。
                  [event.turnId]: retainTurnItemTimings(
                    currentTurn,
                    {
                      ...currentTurn,
                      ...normalizedTurn,
                    },
                    event,
                  ),
                },
        };
      }
      case "plan.updated":
        return {
          checkpoint,
          snapshotMetadata: {
            ...snapshotMetadata,
            plan: event.payload.plan,
            updatedAt: event.timestamp,
          },
        };
      case "usage.updated":
        return {
          checkpoint,
          snapshotMetadata: {
            ...snapshotMetadata,
            contextUsage: event.payload.usage,
            updatedAt: event.timestamp,
          },
        };
      case "provider.error": {
        const currentTurn = state.turnsById[event.turnId];
        const turnsById =
          currentTurn === undefined
            ? state.turnsById
            : {
                ...state.turnsById,
                [event.turnId]: {
                  ...currentTurn,
                  error: event.payload.message,
                  status: event.payload.willRetry ? currentTurn.status : ("failed" as const),
                },
              };
        return {
          checkpoint,
          snapshotMetadata: event.payload.willRetry
            ? snapshotMetadata
            : { ...snapshotMetadata, status: "failed", updatedAt: event.timestamp },
          turnsById,
        };
      }
      case "pending_request.created":
      case "pending_request.resolved":
      case "pending_request.expired": {
        const request = event.payload.request;
        return {
          checkpoint,
          ...retainPendingRequest<Request>(state, request),
          snapshotMetadata: { ...snapshotMetadata, updatedAt: event.timestamp },
        };
      }
    }
  }

  return applyAcceptedEvent;
}
