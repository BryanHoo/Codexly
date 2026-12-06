import { flushSync } from "react-dom";

type ResizeCallback = (entries: readonly ResizeObserverEntry[]) => void;

interface Subscription {
  callback: ResizeCallback;
  active: boolean;
}

interface Target {
  subscriptions: Set<Subscription>;
  waiting: Set<Subscription>;
  lastSize: DOMRectReadOnly | undefined;
}

let observer: ResizeObserver | undefined;
const targets = new Map<Element, Target>();

function deliver(entries: readonly ResizeObserverEntry[]) {
  const batches = new Map<Subscription, ResizeObserverEntry[]>();
  for (const entry of entries) {
    const target = targets.get(entry.target);
    if (!target) continue;

    // 已经收到尺寸的订阅者只在尺寸变化时再次通知。重新观察是为了让后来订阅者拿到最新测量。
    const { width, height } = entry.contentRect;
    const subscribers =
      target.lastSize?.width === width && target.lastSize.height === height
        ? target.waiting
        : target.subscriptions;
    for (const subscription of subscribers) {
      const batch = batches.get(subscription);
      if (batch) batch.push(entry);
      else batches.set(subscription, [entry]);
    }
    target.lastSize = entry.contentRect;
    target.waiting.clear();
  }

  if (batches.size === 0) return;
  // 一次原生通知只同步提交一次，所有订阅者先消费同一轮测量，React 再于绘制前更新 DOM。
  flushSync(() => {
    for (const [subscription, batch] of batches) {
      if (!subscription.active) continue;
      try {
        subscription.callback(batch);
      } catch (error) {
        // 保留原生回调的错误报告，同时让其他订阅者完成更新。
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  });
}

export function observeResize(
  elements: Element | readonly Element[],
  callback: ResizeCallback,
): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  const observed = new Set<Element>(Array.isArray(elements) ? elements : [elements as Element]);
  if (observed.size === 0) return () => undefined;

  const shared = (observer ??= new ResizeObserver(deliver));
  const subscription: Subscription = { callback, active: true };
  for (const element of observed) {
    const target = targets.get(element);
    if (!target) {
      targets.set(element, {
        subscriptions: new Set([subscription]),
        waiting: new Set(),
        lastSize: undefined,
      });
      shared.observe(element);
      continue;
    }
    target.subscriptions.add(subscription);
    if (target.lastSize) {
      // 一轮通知前有多个新订阅者时，只需重新观察一次。
      if (target.waiting.size === 0) {
        shared.unobserve(element);
        shared.observe(element);
      }
      target.waiting.add(subscription);
    }
  }

  return () => {
    if (!subscription.active) return;
    subscription.active = false;
    for (const element of observed) {
      const target = targets.get(element);
      if (!target) continue;
      target.waiting.delete(subscription);
      target.subscriptions.delete(subscription);
      if (target.subscriptions.size === 0) {
        targets.delete(element);
        shared.unobserve(element);
      }
    }
    if (targets.size === 0) {
      shared.disconnect();
      observer = undefined;
    }
  };
}
