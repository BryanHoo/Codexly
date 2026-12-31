import type { AgentGoal } from "@codexly/protocol";
import { useEffect, useRef, useState } from "react";
import { subscribeVisibleToolClock } from "../agent/tool-duration-clock.js";

export function GoalDuration({
  goal,
  format,
}: Readonly<{ goal: AgentGoal; format: (seconds: number) => string }>) {
  const ref = useRef<HTMLSpanElement>(null);
  const [now, setNow] = useState(Date.now);
  const updated = Date.parse(goal.updatedAt);
  const running = goal.status === "active" && Number.isFinite(updated);
  useEffect(() => {
    if (!running || !ref.current) return;
    // 只在可见时按整秒刷新。用最近快照补算，避免把暂停时间算进目标。
    return subscribeVisibleToolClock(ref.current, (time) => {
      setNow(updated + Math.floor((time - updated) / 1000) * 1000);
    });
  }, [running, updated]);
  const elapsed = running ? Math.max(0, Math.floor((now - updated) / 1000)) : 0;
  return <span ref={ref}>{format(goal.timeUsedSeconds + elapsed)}</span>;
}
