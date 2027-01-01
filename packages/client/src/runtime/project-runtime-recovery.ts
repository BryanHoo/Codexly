import type { DetailViewUpdateGate } from "@codexly/frontend-core/application-visibility";
import { scheduleEventFlush } from "@codexly/frontend-core/event-flush-scheduler";
import type { AgentEventConnectionState } from "../event-client.js";
import type { AgentEvent, AgentTaskSnapshotResponse } from "@codexly/protocol";
import type { RuntimeDiagnostics } from "./project-runtime-history.js";
import { getApplicationDetailViewUpdateGate } from "@codexly/frontend-core/application-visibility";
import { recordInternalWarning } from "@codexly/frontend-core/application-diagnostics";
import { AgentEventBuffer } from "./task-runtime.js";
import type { TaskStore } from "./task-store.js";

import { SnapshotRecoveryController } from "@codexly/frontend-core/task-snapshot-recovery";
import type { RecoverTaskSnapshot } from "./project-runtime-history.js";
import { isDeltaEvent } from "./project-runtime-history.js";

export class TaskEventTarget {
  readonly #buffer = new AgentEventBuffer();
  readonly #onRecoveredSnapshot: (
    response: AgentTaskSnapshotResponse,
    target: TaskEventTarget,
  ) => void;
  readonly #recoverSnapshots = new Set<RecoverTaskSnapshot>();
  readonly #recovery: SnapshotRecoveryController<AgentTaskSnapshotResponse>;
  readonly #store: TaskStore;
  readonly #updateGate: DetailViewUpdateGate;
  readonly #diagnostics: RuntimeDiagnostics;
  #cancelFlush: (() => void) | undefined;
  #pendingConnectionState: AgentEventConnectionState | undefined;
  #pendingSnapshot: AgentTaskSnapshotResponse | undefined;
  #suspended: boolean;
  #suspendedBufferOverflowed = false;
  #unsubscribeUpdateGate: () => void = () => undefined;

  public constructor(
    store: TaskStore,
    recoverSnapshot: RecoverTaskSnapshot,
    onRecoveredSnapshot: (response: AgentTaskSnapshotResponse, target: TaskEventTarget) => void,
    updateGate: DetailViewUpdateGate = getApplicationDetailViewUpdateGate(),
    diagnostics: RuntimeDiagnostics = {},
  ) {
    this.#store = store;
    this.#recoverSnapshots.add(recoverSnapshot);
    this.#onRecoveredSnapshot = onRecoveredSnapshot;
    this.#updateGate = updateGate;
    this.#diagnostics = diagnostics;
    this.#suspended = updateGate.isSuspended();
    this.#recovery = new SnapshotRecoveryController(
      async () => this.#recoverSnapshots.values().next().value?.(),
      (response) => {
        this.#onRecoveredSnapshot(response, this);
      },
      () => {
        this.setConnectionState("reconnecting");
      },
      (error) => {
        (this.#diagnostics.onWarning ?? recordInternalWarning)("snapshot_recovery_failed", error);
      },
    );
    this.#unsubscribeUpdateGate = updateGate.subscribe(() => {
      this.#handleUpdateGateChange();
    });
  }

  public get sessionId(): string | undefined {
    return (
      this.#pendingSnapshot?.checkpoint.sessionId ?? this.#store.getState().checkpoint?.sessionId
    );
  }

  public get taskId(): string {
    return this.#store.getState().taskId;
  }

  public addConsumer(recoverSnapshot: RecoverTaskSnapshot): void {
    this.#recoverSnapshots.add(recoverSnapshot);
  }

  public removeConsumer(recoverSnapshot: RecoverTaskSnapshot): number {
    this.#recoverSnapshots.delete(recoverSnapshot);
    return this.#recoverSnapshots.size;
  }

  public resetForSnapshot(): void {
    // 新 Snapshot 是当前 Store 的权威基线，清除旧帧并允许后续事件重新进入增量路径。
    this.#clearScheduledFlush();
    this.#buffer.drain();
    this.#pendingConnectionState = undefined;
    this.#pendingSnapshot = undefined;
    this.#suspendedBufferOverflowed = false;
    this.#recovery.reset();
  }

  public reconcileSnapshot(response: AgentTaskSnapshotResponse): void {
    if (this.#suspended) {
      // 调用方紧接着从项目历史回放。旧缓冲可能已跨快照合并，不能再按末尾序号保留；
      // 这里只延迟 Store 提交，必须立即结束恢复态，否则回放和后续实时事件都会被丢弃。
      this.resetForSnapshot();
      this.#pendingSnapshot = response;
      return;
    }
    this.#store.getState().reconcile(response);
    this.resetForSnapshot();
  }

  public apply(event: AgentEvent): void {
    if (!this.#recovery.isReady) {
      return;
    }
    if (event.type === "acp.write_access.updated" && event.payload.historyChanged) {
      // 重放可能替换整页回合及分页游标，用新快照一起校准。
      this.requestRecovery();
      return;
    }
    if (this.#suspended) {
      if (!this.#suspendedBufferOverflowed && !this.#buffer.push(event)) {
        this.#suspendedBufferOverflowed = true;
      }
      return;
    }
    if (isDeltaEvent(event)) {
      this.#diagnostics.onVisibleDelta?.(event);
      if (this.#cancelFlush === undefined) {
        // 当前帧的首个 Delta 立即进入 Store，避免再叠加一帧首字延迟。
        this.#cancelFlush = scheduleEventFlush(() => {
          this.#cancelFlush = undefined;
          const pendingEvents = this.#buffer.drain();
          if (pendingEvents.length > 0) {
            this.#store.getState().applyEvents(pendingEvents);
          }
        });
        this.#store.getState().applyEvents([event]);
        return;
      }
      if (!this.#buffer.push(event)) {
        this.requestRecovery();
        return;
      }
      return;
    }
    this.#flushThrough(event.sequence);
    this.#store.getState().applyEvents([event]);
  }

  public dispose(): void {
    this.#unsubscribeUpdateGate();
    this.#recovery.dispose();
    this.#clearScheduledFlush();
    this.#buffer.drain();
    this.#pendingConnectionState = undefined;
    this.#pendingSnapshot = undefined;
    this.#suspendedBufferOverflowed = false;
  }

  public requestRecovery(): void {
    if (!this.#recovery.isReady) {
      return;
    }
    this.#clearScheduledFlush();
    this.#buffer.drain();
    this.#pendingSnapshot = undefined;
    this.#suspendedBufferOverflowed = false;
    this.#recovery.requestRecovery();
  }

  public failConnection(error: Error): void {
    // 终态访问错误优先于快照恢复；重置代次并撤销重试，丢弃迟到响应与缓冲增量。
    this.resetForSnapshot();
    this.#store.getState().setError(error);
    this.#store.getState().setConnectionState("closed");
  }

  public setConnectionState(state: AgentEventConnectionState): void {
    if (this.#suspended) {
      this.#pendingConnectionState = state;
      return;
    }
    this.#applyConnectionState(state);
  }

  #applyConnectionState(state: AgentEventConnectionState): void {
    // Socket 连通不代表 Snapshot 已校准，恢复状态优先于底层传输状态。
    const visibleState = state === "connected" && !this.#recovery.isReady ? "reconnecting" : state;
    this.#store.getState().setConnectionState(visibleState);
    if (visibleState === "connected") {
      this.#store.getState().setError(null);
    }
  }

  #flushThrough(sequence: number): void {
    this.#clearScheduledFlush();
    this.#store.getState().applyEvents(this.#buffer.flushThrough(sequence));
  }

  #clearScheduledFlush(): void {
    this.#cancelFlush?.();
    this.#cancelFlush = undefined;
  }

  #handleUpdateGateChange(): void {
    const suspended = this.#updateGate.isSuspended();
    if (this.#suspended === suspended) return;
    this.#suspended = suspended;
    if (suspended) {
      this.#clearScheduledFlush();
      return;
    }
    if (this.#suspendedBufferOverflowed) {
      // 溢出后跳过本轮回放，旧连接态不能留到下一次切回前台。
      this.#pendingConnectionState = undefined;
      this.requestRecovery();
      return;
    }
    let pendingEvents = this.#buffer.drain();
    const pendingSnapshot = this.#pendingSnapshot;
    this.#pendingSnapshot = undefined;
    if (pendingSnapshot !== undefined) {
      this.#store.getState().reconcile(pendingSnapshot);
      pendingEvents = pendingEvents.filter(
        (event) =>
          event.sessionId === pendingSnapshot.checkpoint.sessionId &&
          event.sequence > pendingSnapshot.checkpoint.sequence,
      );
    }
    const pendingConnectionState = this.#pendingConnectionState;
    this.#pendingConnectionState = undefined;
    if (pendingConnectionState !== undefined) {
      this.#applyConnectionState(pendingConnectionState);
    }
    if (pendingEvents.length > 0) {
      // 恢复时只通知一次 Store，避免逐条追赶积压造成前台卡顿。
      this.#store.getState().applyEvents(pendingEvents);
    }
  }
}
