import { useInsertionEffect, useRef, useState } from "react";

function createStableCallback<Args extends readonly unknown[], Result>(latest: {
  current: (...args: Args) => Result;
}): (...args: Args) => Result {
  return (...args) => latest.current(...args);
}

/** 仅供事件和 Effect 调用，渲染期间读取到的是上一次提交的实现。 */
export function useStableCallback<Args extends readonly unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(callback);
  // 提交时先更新实现，子组件的布局 Effect 就能读到本次提交。被丢弃的渲染不会写入。
  useInsertionEffect(() => {
    latest.current = callback;
  });
  // 在模块级工厂创建对外函数，使它只捕获 ref，避免与提交 Effect 共享挂载时的闭包。
  const [stable] = useState(() => createStableCallback(latest));
  return stable;
}
