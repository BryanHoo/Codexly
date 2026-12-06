import { useStableCallback } from "@codexly/ui/core/use-stable-callback";
import { useLayoutEffect } from "react";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";

it("keeps its identity and calls the latest handler from child layout effects", async () => {
  const capture = vi.fn<(callback: (suffix: string) => string, value: string) => void>();

  function Child({ callback, version }: { callback: (suffix: string) => string; version: string }) {
    useLayoutEffect(() => {
      capture(callback, callback(version));
    }, [callback, version]);
    return null;
  }

  function Parent({ version }: { version: string }) {
    const callback = useStableCallback((suffix: string) => `${version}:${suffix}`);
    return <Child callback={callback} version={version} />;
  }

  await using screen = await render(<Parent version="first" />);
  const first = capture.mock.lastCall?.[0];
  expect(capture).toHaveBeenLastCalledWith(first, "first:first");

  await screen.rerender(<Parent version="second" />);
  expect(capture.mock.lastCall?.[0]).toBe(first);
  expect(capture).toHaveBeenLastCalledWith(first, "second:second");
});
