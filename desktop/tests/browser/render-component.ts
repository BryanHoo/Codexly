/// <reference lib="esnext.disposable" />

// 单独 lint 浏览器测试文件时，应用的 tsconfig 不一定生效，由渲染器声明异步释放所需的类型。
import { render as renderReact } from "vitest-browser-react";

// Oxc 的降级助手在旧 WebKit 上使用全局注册的同名符号。
const asyncDispose: typeof Symbol.asyncDispose =
  Symbol.asyncDispose ?? (Symbol.for("Symbol.asyncDispose") as typeof Symbol.asyncDispose);

// 显式卸载和作用域释放共享 Promise，避免重复卸载。
export async function render(...args: Parameters<typeof renderReact>) {
  const screen = await renderReact(...args);
  const unmount = screen.unmount;
  let disposal: Promise<void> | undefined;
  const dispose = () => (disposal ??= unmount());
  return Object.assign(screen, { unmount: dispose, [asyncDispose]: dispose });
}
