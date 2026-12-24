import type { CursorAnchor, CursorUpdate } from "@agentclientprotocol/sdk/unstable";

interface ForkCursor {
  anchor: CursorAnchor;
  fork: boolean;
  rewind: boolean;
}

export class AcpForkCursors {
  readonly #sessions = new Map<string, Map<string, ForkCursor>>();

  // 原生分支已绑定，首次回放成功前仍须校准来源快照。
  readonly pendingReplays = new Set<string>();
  readonly pendingRewinds = new Map<string, { cursorId: string; confirmed?: boolean }>();

  update(sessionId: string, update: CursorUpdate): void {
    let session = this.#sessions.get(sessionId);
    if (!session) {
      if (!update.anchor || this.#sessions.size >= 64) return;
      session = new Map<string, ForkCursor>();
      this.#sessions.set(sessionId, session);
    }
    const previous = session.get(update.cursorId);
    const rewind = update._meta?.["codexly.dev/rewind"] === "available";
    if (previous) {
      if (Object.hasOwn(update, "capabilities")) {
        previous.fork = !!update.capabilities?.fork;
        previous.rewind = rewind;
      }
    } else if (update.anchor) {
      // 游标属于 Agent 和当前会话。限制每个会话的驻留数量，旧游标可降级为聊天接续。
      if (session.size >= 4096) {
        const oldest = session.keys().next().value;
        if (oldest !== undefined) session.delete(oldest);
      }
      session.set(update.cursorId, {
        anchor: update.anchor,
        fork: !!update.capabilities?.fork,
        rewind,
      });
    }
  }

  forkPoint(sessionId: string, previousReplyId?: string, userId?: string) {
    return this.#point(sessionId, "fork", userId, previousReplyId);
  }

  delete(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  rewindPoint(sessionId: string, userId?: string, previousReplyId?: string) {
    return this.#point(sessionId, "rewind", userId, previousReplyId);
  }

  #point(
    sessionId: string,
    capability: "fork" | "rewind",
    userId?: string,
    previousReplyId?: string,
  ) {
    for (const [id, cursor] of this.#sessions.get(sessionId) ?? []) {
      const { anchor } = cursor;
      if (!cursor[capability] || !("messageId" in anchor)) continue;
      if (
        anchor.type === "user_message" &&
        anchor.position === "before" &&
        anchor.messageId === userId
      )
        return id;
      if (
        anchor.type === "agent_message" &&
        anchor.position === "after" &&
        anchor.messageId === previousReplyId
      )
        return id;
    }
    return undefined;
  }
}
