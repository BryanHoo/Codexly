import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../core/tooltip.js";
import { Confirmation, ConfirmationActions, ConfirmationTitle } from "./confirmation.js";
import { Message, MessageActions, MessageContent, MessageCopyAction } from "./message.js";
import { AgentLocaleProvider } from "./locale.js";

describe("AI Elements message and confirmation components", () => {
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
