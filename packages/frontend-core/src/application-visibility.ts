export type DetailViewUpdateGate = Readonly<{
  isSuspended: () => boolean;
  subscribe: (listener: () => void) => () => void;
}>;

const currentDocument = () => (typeof document === "undefined" ? undefined : document);

// 只依据页面可见性，失焦但仍可见的分屏和窗口继续正常刷新。
export const pageVisibility: DetailViewUpdateGate = {
  isSuspended: () => currentDocument()?.visibilityState === "hidden",
  subscribe(listener) {
    const target = currentDocument();
    target?.addEventListener("visibilitychange", listener);
    return () => {
      target?.removeEventListener("visibilitychange", listener);
    };
  },
};

export function installApplicationSuspensionEffects(setPollingActive?: (active: boolean) => void) {
  const root = document.documentElement;
  const synchronize = () => {
    const suspended = pageVisibility.isSuspended();
    root.toggleAttribute("data-detail-view-suspended", suspended);
    setPollingActive?.(!suspended);
  };
  synchronize();
  const unsubscribe = pageVisibility.subscribe(synchronize);
  return () => {
    unsubscribe();
    root.removeAttribute("data-detail-view-suspended");
  };
}

export function runDetailViewInterval(
  gate: DetailViewUpdateGate,
  callback: () => void,
  intervalMs: number,
): () => void {
  let intervalId: ReturnType<typeof setInterval> | undefined;
  const stopInterval = () => {
    if (intervalId !== undefined) clearInterval(intervalId);
    intervalId = undefined;
  };
  const synchronize = (runImmediately: boolean) => {
    stopInterval();
    if (gate.isSuspended()) return;
    intervalId = setInterval(callback, intervalMs);
    if (runImmediately) callback();
  };
  synchronize(false);
  const unsubscribe = gate.subscribe(() => {
    synchronize(true);
  });
  return () => {
    unsubscribe();
    stopInterval();
  };
}
