import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useSplitInspector } from "./split-inspector.js";

export function WorkbenchInspectorMotion({
  children,
  open,
  shellRef,
}: Readonly<{
  children: ReactNode;
  open: boolean;
  shellRef: RefObject<HTMLDivElement | null>;
}>) {
  const target = useSplitInspector()?.target;
  const lastOpenContent = useRef<ReactNode>(null);
  const [retained, setRetained] = useState(open);

  useLayoutEffect(() => {
    if (open) lastOpenContent.current = children;
  }, [children, open]);

  useLayoutEffect(() => {
    const panel = (target ?? shellRef.current)?.querySelector<HTMLElement>(
      ":scope > .workbench-inspector",
    );
    if (!panel) return;
    panel.inert = !open;
    if (open) {
      if (!panel.hasAttribute("data-inspector-entered")) {
        // 先提交屏外位置，再切到展开位置，兼容尚未支持 @starting-style 的浏览器。
        getComputedStyle(panel).getPropertyValue("transform");
        panel.setAttribute("data-inspector-entered", "");
      }
      setRetained(true);
      return;
    }

    const release = () => {
      lastOpenContent.current = null;
      setRetained(false);
    };
    const animations = panel.getAnimations();
    if (animations.length === 0) {
      release();
      return;
    }
    // 关闭时保留最后一帧的内容，按实际过渡结束卸载。快速重开会取消这次卸载。
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!cancelled) release();
    });
    return () => {
      cancelled = true;
    };
  }, [open, shellRef, target]);

  return open ? children : retained ? lastOpenContent.current : null;
}
