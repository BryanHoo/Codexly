import { observeResize } from "@codexly/ui/core/observe-resize";
import { useLayoutEffect, useRef, useState } from "react";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";

it("把多个尺寸订阅的 React 更新一次提交在原生回调内", async () => {
  const NativeResizeObserver = globalThis.ResizeObserver;
  const delivery = vi.fn<(text: string | null) => void>();
  const commit = vi.fn<(text: string) => void>();
  const observer = vi.spyOn(globalThis, "ResizeObserver").mockImplementation(function (callback) {
    return new NativeResizeObserver((entries, native) => {
      callback(entries, native);
      delivery(entries[0]?.target.parentElement?.querySelector("output")?.textContent ?? null);
    });
  });

  function Harness() {
    const first = useRef<HTMLDivElement>(null);
    const second = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(0);
    const [height, setHeight] = useState(0);
    useLayoutEffect(() => {
      if (!first.current || !second.current) return;
      const stopWidth = observeResize([first.current, second.current], (entries) => {
        setWidth(entries.reduce((total, entry) => total + entry.contentRect.width, 0));
      });
      const stopHeight = observeResize(second.current, ([entry]) => {
        if (entry) setHeight(entry.contentRect.height);
      });
      return () => {
        stopWidth();
        stopHeight();
      };
    }, []);
    useLayoutEffect(() => {
      commit(`${width}×${height}`);
    }, [width, height]);
    return (
      <section>
        <div ref={first} style={{ width: 80, height: 20 }} />
        <div ref={second} style={{ width: 30, height: 40 }} />
        <output>{width}×{height}</output>
      </section>
    );
  }

  try {
    await using screen = await render(<Harness />);
    await expect.element(screen.getByRole("status")).toHaveTextContent("110×40");
    expect(delivery.mock.calls).toEqual([["110×40"]]);
    expect(commit.mock.calls).toEqual([["0×0"], ["110×40"]]);
    expect(observer).toHaveBeenCalledTimes(1);
  } finally {
    observer.mockRestore();
  }
});

it("补发后来订阅者的初始尺寸，退订时保留其他订阅", async () => {
  await using screen = await render(<div data-testid="target" style={{ width: 80, height: 20 }} />);
  const target = screen.getByTestId("target").element() as HTMLElement;
  const first = vi.fn();
  const second = vi.fn();
  const stopFirst = observeResize(target, first);
  let stopSecond: (() => void) | undefined;
  try {
    await expect.poll(() => first.mock.calls.length).toBe(1);
    stopSecond = observeResize(target, second);
    await expect.poll(() => second.mock.calls.length).toBe(1);
    expect(second.mock.calls[0]).toEqual(first.mock.calls[0]);
    expect(first).toHaveBeenCalledTimes(1);

    stopFirst();
    stopFirst();
    target.style.width = "120px";
    await expect.poll(() => second.mock.calls.length).toBe(2);
    expect(second).toHaveBeenLastCalledWith([
      expect.objectContaining({ contentRect: expect.objectContaining({ width: 120 }) }),
    ]);
    expect(first).toHaveBeenCalledTimes(1);
  } finally {
    stopSecond?.();
    stopFirst();
  }
});
