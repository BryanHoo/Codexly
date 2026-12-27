import type { TextSnapshot } from "@codexly/frontend-core/append-only-text";
import { lazy, Suspense, useState, type ComponentType, type ReactNode } from "react";

export function createLazyMessageResponse<
  Props extends {
    children?: ReactNode;
    className?: string;
    mode?: string;
    isAnimating?: boolean;
    textSource?: TextSnapshot;
  },
>(loadMessageResponse: () => Promise<{ default: ComponentType<Props> }>) {
  // 每个宿主在模块初始化时绑定一次懒加载入口，正文仍由各端的渲染器处理。
  const DeferredMessageResponse = lazy(loadMessageResponse);

  return function LazyMessageResponse(props: Props) {
    const { children = "", className = "", textSource } = props;
    const isStatic = props.mode === "static" && props.isAnimating === false;
    // 流式回答收尾仍复用原来的 Markdown 树，不能换掉用户正在选择的段落。
    const [startedStatic] = useState(isStatic);
    // 快照优先于 children。仅当单块原文一致且无 Markdown、网址或引用语法时跳过解析和订阅。
    if (
      startedStatic &&
      isStatic &&
      typeof children === "string" &&
      (!textSource || (textSource.chunkCount === 1 && textSource.chunks[0] === children)) &&
      /^[\p{L}\p{N}][\p{L}\p{N} ,!?，。！？、;；-]*$/u.test(children)
    ) {
      return (
        <div className={`size-full markdown-typography ${className}`}>
          <p>{children}</p>
        </div>
      );
    }
    // 保持与 Streamdown 相同的首层段落结构，避免异步升级前发生行内布局跳变。
    const fallback = (
      <div className={`size-full whitespace-pre-wrap break-words ${className}`}>
        <p>{children}</p>
      </div>
    );

    return (
      <Suspense fallback={fallback}>
        <DeferredMessageResponse {...props} className={className}>
          {children}
        </DeferredMessageResponse>
      </Suspense>
    );
  };
}
