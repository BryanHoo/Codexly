import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { LocalTask } from "@codexly/core";
import type { AcpProviderConnection } from "./provider-connection.js";
import type { AcpHistory } from "./history.js";
import type { AcpHistoryEntry } from "./replay-anchor.js";
import { supportsAirRewind } from "./goal.js";

/** 仅允许已绑定、无工作且有完整历史的会话退回最后一次用户输入之前。 */
export async function rewindAcpTurn(
  task: LocalTask,
  expected: string,
  link: AcpProviderConnection,
  history: AcpHistory,
) {
  const { id, sessionId } = task;
  const agent = link.instance;
  if (!agent || !sessionId || link.sessions.get(id) !== sessionId || !agent.canReplaySessions)
    throw new Error("当前会话不支持回退");
  if (
    task.archived ||
    task.status !== "idle" ||
    agent.hasBackgroundWork(sessionId) ||
    link.subagents.hasWork(sessionId) ||
    !(await history.hasCompleteHistory(id)) ||
    (await history.forkPrefix(id))
  )
    throw new Error("会话未就绪或历史不完整");

  const attempt = { uncertain: false };
  async function* prefix() {
    let previous: AcpHistoryEntry | undefined;
    let last: AcpHistoryEntry | undefined;
    for await (const current of history.entries(id)) {
      if (last) yield last;
      previous = last;
      last = current;
    }
    if (!last || !previous || last.turn.id !== expected || last.turn.acpBackground)
      throw new Error("只能回退最后一轮，且必须保留首轮");
    const reply = previous.turn.items.at(-1);
    const prefix = "acp:message:assistant:";
    const after = reply?.id.startsWith(prefix) ? reply.id.slice(prefix.length) : undefined;
    if (!agent || !sessionId) throw new Error("会话已断开");
    agent.assertSessionReady(sessionId);
    const cursorId = agent.forkCursors.rewindPoint(sessionId, last.acpMessageId, after);
    if (!cursorId) throw new Error("Agent 未公布可回退的游标");
    attempt.uncertain = true;
    const params = { sessionId, cursorId };
    const options = { cancellationSignal: AbortSignal.timeout(15000), stopWaitingOnCancel: true };
    // v1 的 AIR 扩展与旧草案使用不同确认方式。选定后只发一次，超时或确认不明必须重放。
    const air =
      (task.provider === "codex" || task.provider === "claude") &&
      supportsAirRewind(agent.initialization._meta);
    const pending: { cursorId: string; confirmed?: boolean } = { cursorId };
    agent.forkCursors.pendingRewinds.set(sessionId, pending);
    try {
      const response = await agent.transport.agent.request(
        air ? "_session/rewind" : "session/rewind",
        params,
        options,
      );
      await agent.drainUpdates();
      if (!air) {
        if (!pending.confirmed || typeof response !== "object" || Array.isArray(response))
          throw new Error("未收到匹配的回退确认");
        return;
      }
      if (
        pending.confirmed !== undefined ||
        !response ||
        typeof response !== "object" ||
        !("rewound" in response)
      )
        throw new Error("未收到回退确认");
      if (response.rewound !== true) {
        if (response.rewound === false) attempt.uncertain = false;
        throw new Error("Agent 拒绝回退");
      }
      agent.forkCursors.delete(sessionId);
    } catch (error) {
      if (
        pending.confirmed === undefined &&
        error instanceof RequestError &&
        (error.code === -32602 || error.code === -32601)
      )
        attempt.uncertain = false;
      throw error;
    } finally {
      agent.forkCursors.pendingRewinds.delete(sessionId);
    }
  }
  try {
    // 持历史写锁逐轮复制前缀，只有原生确认后才提交新指针；拒绝时旧投影不变。
    await history.replace(id, prefix());
  } catch (error) {
    if (attempt.uncertain) {
      agent.forkCursors.delete(sessionId);
      await history.markIncomplete(id);
    }
    throw error;
  }
}
