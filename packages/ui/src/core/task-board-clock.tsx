import {
  pageVisibility,
  runDetailViewInterval,
} from "@codexly/frontend-core/application-visibility";
import { useEffect, useState } from "react";

export function useTaskBoardNow(enabled: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    // 每个看板共用分钟时钟，重新启用和回到前台时按绝对时间校准。
    const tick = () => {
      setNow(Date.now());
    };
    if (!pageVisibility.isSuspended()) tick();
    return runDetailViewInterval(pageVisibility, tick, 60_000);
  }, [enabled]);
  return now;
}
