import type { AgentItem } from "@codexly/protocol";
import { getUtf8ByteLength } from "./byte-lru.js";
import type { CommandOutputView } from "./command-output-buffer.js";

export const MAX_TASK_COMMAND_OUTPUT_BYTES = 8 * 1_048_576;
export const RETAINED_COMMAND_OUTPUT_MARKER = "__CODEXLY_RETAINED_COMMAND_OUTPUT__";
const retainedCommandOutputMarkerBytes = getUtf8ByteLength(RETAINED_COMMAND_OUTPUT_MARKER);

type CommandItem = Extract<AgentItem, { type: "command" }>;

interface CommandOutputStore {
  getRetainedBytes(): number;
  peek(): CommandItem | { type: Exclude<AgentItem["type"], "command"> };
  readCommandOutput(): CommandOutputView | undefined;
  replace(item: CommandItem): void;
}

export interface CommandOutputBudget {
  commandOutputAccessByItemKey: Map<string, number>;
  commandOutputAccessSequence: number;
  commandOutputBytes: number;
  commandOutputBytesByItemKey: Map<string, number>;
}

export function createCommandOutputBudget(): CommandOutputBudget {
  return {
    commandOutputAccessByItemKey: new Map(),
    commandOutputAccessSequence: 0,
    commandOutputBytes: 0,
    commandOutputBytesByItemKey: new Map(),
  };
}

export type CommandOutputBudgetUpdate = Readonly<{
  budget: CommandOutputBudget;
  retainedBytesDeltaByItemKey: ReadonlyMap<string, number>;
}>;

export function updateCommandOutputBudget<Store extends CommandOutputStore>(input: {
  previousBudget: CommandOutputBudget;
  changedItemStores?: Set<Store>;
  sourceItemStoresByKey: ReadonlyMap<string, Store>;
  touchedItemKeys: readonly string[];
}): CommandOutputBudgetUpdate {
  const { commandOutputAccessByItemKey, commandOutputBytesByItemKey } = input.previousBudget;
  let { commandOutputAccessSequence, commandOutputBytes } = input.previousBudget;
  const retainedBytesDeltaByItemKey = new Map<string, number>();

  for (const itemKey of new Set(input.touchedItemKeys)) {
    const previousOutputBytes = commandOutputBytesByItemKey.get(itemKey) ?? 0;
    const itemStore = input.sourceItemStoresByKey.get(itemKey);
    const commandOutput = itemStore?.readCommandOutput();
    // 删除后重新插入将最近写入的命令移到 Map 末尾，超限时按迭代顺序淘汰，无需排序。
    commandOutputAccessByItemKey.delete(itemKey);
    if (!commandOutput?.hasOutput) {
      commandOutputBytesByItemKey.delete(itemKey);
      commandOutputBytes -= previousOutputBytes;
      continue;
    }

    commandOutputBytesByItemKey.set(itemKey, commandOutput.outputBytes);
    commandOutputBytes += commandOutput.outputBytes - previousOutputBytes;
    // 重建历史页索引时，已淘汰的占位符仍占预算，但不能再次作为输出淘汰。
    const item = itemStore?.peek();
    if (item?.type === "command" && item.output === RETAINED_COMMAND_OUTPUT_MARKER) continue;
    commandOutputAccessSequence += 1;
    commandOutputAccessByItemKey.set(itemKey, commandOutputAccessSequence);
  }

  for (const itemKey of commandOutputAccessByItemKey.keys()) {
    if (commandOutputBytes <= MAX_TASK_COMMAND_OUTPUT_BYTES) {
      break;
    }
    const itemStore = input.sourceItemStoresByKey.get(itemKey);
    const item = itemStore?.peek();
    if (itemStore === undefined || item?.type !== "command") {
      continue;
    }
    const previousOutputBytes = commandOutputBytesByItemKey.get(itemKey) ?? 0;
    const previousRetainedBytes = itemStore.getRetainedBytes();
    const commandOutput = itemStore.readCommandOutput();
    itemStore.replace({
      ...item,
      output: RETAINED_COMMAND_OUTPUT_MARKER,
      outputOmitted: {
        bytes:
          (commandOutput?.outputOmitted.bytes ?? item.outputOmitted.bytes) + previousOutputBytes,
        lines:
          (commandOutput?.outputOmitted.lines ?? item.outputOmitted.lines) +
          (commandOutput?.outputLines ?? 0),
      },
    });
    input.changedItemStores?.add(itemStore);
    commandOutputAccessByItemKey.delete(itemKey);
    commandOutputBytesByItemKey.set(itemKey, retainedCommandOutputMarkerBytes);
    commandOutputBytes -= previousOutputBytes - retainedCommandOutputMarkerBytes;
    retainedBytesDeltaByItemKey.set(itemKey, itemStore.getRetainedBytes() - previousRetainedBytes);
  }

  return {
    budget: {
      commandOutputAccessByItemKey,
      commandOutputAccessSequence,
      commandOutputBytes,
      commandOutputBytesByItemKey,
    },
    retainedBytesDeltaByItemKey,
  };
}
