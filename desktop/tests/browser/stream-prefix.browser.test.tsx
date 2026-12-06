import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import { MessageResponse as WebResponse } from "../../../apps/web/src/shared/components/agent/message-response.js";
import { MessageResponse as DesktopResponse } from "../../src/shared/components/agent/message-response.js";
import { AppendOnlyTextBuffer } from "@codexly/frontend-core/append-only-text";
import "../../src/shared/styles/globals.css";

for (const [name, Response] of [["Web", WebResponse], ["桌面", DesktopResponse]] as const) {
  it(`${name} 将 CodeFree O 回复中的文件代码片段变成引用`, async () => {
    const onOpenFileReference = vi.fn();
    const text = "1. `src/api/subject.js:12`：调用 `getSubject`\n2. `library/index.vue` 和 `library.data.js`，继续访问 `/gdp/subject-collection/library`。\n\n```js\nconst path = 'data.json';\n```";
    const buffer = new AppendOnlyTextBuffer(text);
    await using screen = await render(
      <Response textSource={buffer.getSnapshot()} mode="static" onOpenFileReference={onOpenFileReference} />,
    );
    expect(screen.container.querySelectorAll("[data-file-reference]")).toHaveLength(3);
    await screen.getByRole("button", { name: /subject\.js/ }).click();
    expect(onOpenFileReference).toHaveBeenLastCalledWith({ path: "src/api/subject.js", lineNumber: 12, lookup: true });
    await screen.getByRole("button", { name: "library/index.vue" }).click();
    expect(onOpenFileReference).toHaveBeenLastCalledWith({ path: "library/index.vue", lineNumber: null, lookup: true });
  });
  it(`${name} 窄屏的 Antigravity 文件名继承链接色并且可以打开`, async () => {
    const label = "apps/web/.../workbench-shell-layout.tsx";
    const path = "/workspace/apps/web/src/features/workbench/components/workbench-shell-layout.tsx";
    const onOpenFileReference = vi.fn();
    const buffer = new AppendOnlyTextBuffer("### 改动说明\n\n- [`" + label + "`](file://");
    const message = (mode: "streaming" | "static") => (
      <div style={{ width: 240 }}>
        <Response textSource={buffer.getSnapshot()} mode={mode} onOpenFileReference={onOpenFileReference} />
      </div>
    );
    await using screen = await render(message("streaming"));
    buffer.append(path + "#L12-L18) 和 [相对路径](src/main.ts#L24)");
    await screen.rerender(message("streaming"));
    const file = screen.getByRole("button", { name: label + " (line 12)" });
    await expect.element(file).toBeVisible();

    await screen.rerender(message("static"));
    await expect.element(file).toBeVisible();
    const element = file.element();
    const code = element.querySelector("code");
    expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
    expect(code && getComputedStyle(code).color).toBe(getComputedStyle(element).color);
    await file.click();
    expect(onOpenFileReference).toHaveBeenLastCalledWith({ path, lineNumber: 12 });

    await screen.getByRole("button", { name: "相对路径 (line 24)" }).click();
    expect(onOpenFileReference).toHaveBeenLastCalledWith({ path: "src/main.ts", lineNumber: 24 });
  });
  it(`${name} 长段落流式追加时不把首字单独渲染成一段`, async () => {
    const buffer = new AppendOnlyTextBuffer("我");
    await using screen = await render(<Response textSource={buffer.getSnapshot()} mode="streaming" isAnimating />);
    buffer.append("已定位问题，**补丁格式需要保留上下文**。".repeat(500));
    await screen.rerender(<Response textSource={buffer.getSnapshot()} mode="streaming" isAnimating />);
    expect([...screen.container.querySelectorAll("p")].some((p) => p.textContent === "我")).toBe(false);
    expect(screen.container.textContent).toBe(buffer.materialize());
    await screen.rerender(<Response textSource={buffer.getSnapshot()} mode="static" isAnimating={false} />);
    await expect
      .poll(() => screen.container.querySelector("[data-streaming-markdown-preview]"), { timeout: 10_000 })
      .toBeNull();
    expect(screen.container.querySelectorAll("p")).toHaveLength(1);
    expect(screen.container.textContent).toBe(buffer.materialize().replaceAll("**", ""));
  });
  it(`${name} 单字前缀在最终回复替换后不残留`, async () => {
    const buffer = new AppendOnlyTextBuffer("我");
    await using screen = await render(<Response textSource={buffer.getSnapshot()} mode="streaming" isAnimating />);
    buffer.append("先检查问题。\n\n");
    await screen.rerender(<Response textSource={buffer.getSnapshot()} mode="streaming" isAnimating />);
    const final = new AppendOnlyTextBuffer("已定位并复现，是 **Web 端处理 diff 的缺陷**。\n\n解释正文。");
    await screen.rerender(<Response textSource={final.getSnapshot()} mode="static" isAnimating={false} />);
    expect(screen.container.textContent).not.toContain("我");
    expect(screen.container.querySelector("p")?.textContent).toBe("已定位并复现，是 Web 端处理 diff 的缺陷。");
  });
}
