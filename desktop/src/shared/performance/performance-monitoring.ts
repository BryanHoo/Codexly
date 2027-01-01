import type { EventStreamMetricsResponse } from "@codexly/protocol";
import {
  applicationPerformanceMetrics,
  PERFORMANCE_MONITORING_ENABLED,
  type PerformanceSnapshot,
} from "./performance-metrics.js";

type ReadEvents = () => Promise<EventStreamMetricsResponse>;

export function installPerformanceMonitoring(readEvents: ReadEvents): void {
  if (!PERFORMANCE_MONITORING_ENABLED) return;
  const metrics = applicationPerformanceMetrics;
  Object.defineProperty(window, "__CODEAGENT_PERFORMANCE__", {
    configurable: true,
    value: {
      snapshot: () => metrics.snapshot(performance.now()),
      // 仅在诊断者主动取样时读后台，日常渲染和启动不产生探测或轮询。
      events: async () => {
        const result = await readEvents();
        metrics.updateEventTotals(result.projects);
        return result;
      },
    },
  });
  if (!("PerformanceObserver" in window)) return;
  if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) return;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) metrics.recordLongTask(entry.duration);
  });
  observer.observe({ entryTypes: ["longtask"] });
}

declare global {
  interface Window {
    __CODEAGENT_PERFORMANCE__?: Readonly<{ snapshot: () => PerformanceSnapshot; events: ReadEvents }>;
  }
}
