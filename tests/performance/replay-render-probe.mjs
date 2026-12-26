// 由 Playwright 在应用加载前注入，随浏览器上下文销毁。
export function installRenderProbe() {
  const components = new Set([0, 1, 11, 14, 15]);
  const renderers = new Map();
  let totals;
  function visit(first) {
    for (let fiber = first; fiber; fiber = fiber.sibling) {
      // React 19 的 PerformedWork 标记只统计进入本次 commit 的组件。
      if (fiber.flags & 1 && components.has(fiber.tag)) {
        totals.renders++;
        const props = fiber.memoizedProps;
        if (
          totals.turnId &&
          props?.turnId === totals.turnId &&
          typeof props.turnIndex === "number" &&
          props.onForkTask
        ) {
          totals.turnRenders++;
        }
      }
      if (fiber.child && fiber.child !== fiber.alternate?.child) visit(fiber.child);
    }
  }
  globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers,
    checkDCE() {},
    inject(renderer) {
      const id = renderers.size + 1;
      renderers.set(id, renderer);
      return id;
    },
    onCommitFiberRoot(_id, root) {
      if (!totals || root.current === root.current.alternate) return;
      totals.commits++;
      if (root.current.child !== root.current.alternate?.child) visit(root.current.child);
    },
  };
  globalThis.__codexlyReplayProbe = {
    start(turnId) {
      if (
        !renderers.size ||
        [...renderers.values()].some(({ version }) => !version.startsWith("19."))
      ) {
        throw new Error("Replay 基准需要已挂载的 React 19 renderer");
      }
      totals = { commits: 0, renders: 0, turnId, turnRenders: 0 };
    },
    stop() {
      const result = totals;
      totals = undefined;
      return result;
    },
  };
}
