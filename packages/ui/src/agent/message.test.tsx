import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../core/tooltip.js";
import { Confirmation, ConfirmationActions, ConfirmationTitle } from "./confirmation.js";
import { Message, MessageActions, MessageContent, MessageCopyAction } from "./message.js";
import { AgentLocaleProvider } from "./locale.js";
import { createLazyMessageResponse } from "./lazy-message-response.js";

describe("AI Elements message and confirmation components", () => {
  it("静态纯文本无需加载 Markdown", () => {
    const load = vi.fn(() => Promise.resolve({ default: () => null }));
    const Response = createLazyMessageResponse(load);
    const html = renderToStaticMarkup(
      <Response
        mode="static"
        isAnimating={false}
        textSource={{ chunks: ["答复 1-2"], chunkCount: 1 }}
      >
        答复 1-2
      </Response>,
    );
    expect(html).toContain("<p>答复 1-2</p>");
    expect(html).toContain("markdown-typography");
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    ["答复", "streaming"],
    ["# 标题", "static"],
    ["问题\n第二行", "static"],
    ["1. 列表", "static"],
    ["[链接](https://example.org)", "static"],
    ["@src/app.ts", "static"],
    ["www.example.org", "static"],
    ["中间 **强调**", "static"],
  ] as const)("交给原始 Markdown 渲染器处理 %s (%s)", (content, mode) => {
    const load = vi.fn(() => Promise.resolve({ default: () => null }));
    const Response = createLazyMessageResponse(load);
    renderToStaticMarkup(
      <Response mode={mode} isAnimating={mode === "streaming"}>
        {content}
      </Response>,
    );
    expect(load).toHaveBeenCalled();
  });

  it("renders MessageCopyAction with accessible copy label and data-copied state", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Message from="assistant">
          <MessageContent>答复正文</MessageContent>
          <MessageActions>
            <MessageCopyAction
              copiedLabel="已复制"
              copyLabel="复制消息"
              onCopy={vi.fn(() => Promise.resolve(true))}
            />
          </MessageActions>
        </Message>
      </TooltipProvider>,
    );

    expect(html).toContain('aria-label="复制消息"');
    expect(html).toContain('data-copied="false"');
    expect(html).toContain("lucide-copy");
  });

  it("renders Confirmation with clear pending approval framing", () => {
    const html = renderToStaticMarkup(
      <AgentLocaleProvider translate={(key) => key}>
        <Confirmation approval={{ id: "req-1" }} state="approval-requested">
          <ConfirmationTitle>运行命令</ConfirmationTitle>
          <ConfirmationActions />
        </Confirmation>
      </AgentLocaleProvider>,
    );

    expect(html).toContain('data-state="approval-requested"');
    expect(html).toContain("agent-confirmation");
  });
});
