import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppendOnlyTextBuffer } from "@codexly/frontend-core/append-only-text";
import { Message, MessageContent } from "@codexly/workbench/views/message";
import { MessageResponse } from "@codexly/workbench/views/message-response";
import {
  renderWithTooltipProvider,
  resolveStreamdownMermaidVersion,
  resolveStreamdownDompurifyVersion,
} from "./agent-components.test-support.js";

describe("agent Markdown components", () => {
  it("keeps oversized static snapshots on the incremental preview path for asynchronous finalization", () => {
    const buffer = new AppendOnlyTextBuffer("- **列表项**\n".repeat(2_000));
    const markup = renderToStaticMarkup(
      <MessageResponse textSource={buffer.getSnapshot()} mode="static" isAnimating={false} />,
    );
    expect(markup.includes("data-streaming-markdown-preview")).toBe(true);
    expect(markup.includes("data-streaming-text-reveal")).toBe(false);
    expect(markup.includes("**列表项**")).toBe(true);
  });
  it("preserves Mermaid rendering in the incremental snapshot path", () => {
    const buffer = new AppendOnlyTextBuffer("```mermaid\ngraph TD\nA-->B");
    const markup = renderToStaticMarkup(
      <MessageResponse textSource={buffer.getSnapshot()} mode="streaming" isAnimating />,
    );
    expect(markup).toMatch(/animate-spin|data-streamdown="mermaid-block"/u);
    expect(markup).not.toContain('data-language="mermaid"');
    expect(markup).not.toContain("graph TD");
  });

  it("animates only the active streaming response", () => {
    const active = renderToStaticMarkup(
      <MessageResponse mode="streaming" isAnimating>
        {"Streaming words arrive"}
      </MessageResponse>,
    );
    const settled = renderToStaticMarkup(
      <MessageResponse mode="static" isAnimating={false}>
        {"Streaming words arrive"}
      </MessageResponse>,
    );

    expect(active).toContain("data-sd-animate");
    expect(settled).not.toContain("data-sd-animate");
  });

  it("renders assistant Markdown as semantic HTML", () => {
    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse>{"## 结果\n\n- 支持 **Markdown**\n- 支持 `code`"}</MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toMatch(/<h2[^>]*>结果<\/h2>/);
    expect(markup).toContain('data-streamdown="unordered-list"');
    expect(markup).toContain('data-streamdown="strong">Markdown</span>');
    expect(markup).toContain('data-streamdown="inline-code">code</code>');
    expect(markup).not.toContain("## 结果");
  });

  it.each(["static", "streaming"] as const)(
    "separates a bold section title from a continuing numbered list in %s mode",
    (mode) => {
      const source =
        "**优先处理**\n\n1. 第一项\n2. 第二项\n3. 第三项\n\n**功能与性能问题**\n4. 第四项";
      const markup = renderToStaticMarkup(
        <MessageResponse
          mode={mode}
          {...(mode === "streaming"
            ? { textSource: new AppendOnlyTextBuffer(source).getSnapshot() }
            : {})}
        >
          {source}
        </MessageResponse>,
      );

      expect(markup).toMatch(/功能与性能问题<\/span><\/p>\s*<ol[^>]*start="4"/u);
      expect(markup).toContain("第四项");
    },
  );

  it("共享渲染保留中文标签的粗体和空格，跳过转义和代码", () => {
    const markup = renderToStaticMarkup(
      <MessageResponse mode="static">
        {"**持续对话： **使用 `**代码： **` 和 \\*\\*原文： \\*\\*"}
      </MessageResponse>,
    );
    expect(markup).toContain('data-streamdown="strong">持续对话：</span> 使用');
    expect(markup).toContain("**代码： **</code>");
    expect(markup).toContain("**原文： **");
  });

  it("renders streamed-style strong emphasis before adjacent Chinese text", () => {
    const markup = renderToStaticMarkup(
      <MessageResponse>
        {"结论： **在该源码版本中，目标模式由本地 Codex 实现。**准确说是本地编排。"}
      </MessageResponse>,
    );

    expect(markup).toContain(
      'data-streamdown="strong">在该源码版本中，目标模式由本地 Codex 实现</span>。准确说是本地编排。',
    );
    expect(markup).not.toContain("**");
  });

  it.each(["static", "streaming"] as const)(
    "renders bold Chinese text containing inline code in %s mode",
    (mode) => {
      const source = "**0.164.0 支持 `feedback/save`。**之前我把本地检出的版本误当成了 0.164.0。";
      const markup = renderToStaticMarkup(
        <MessageResponse mode={mode} textSource={new AppendOnlyTextBuffer(source).getSnapshot()} />,
      );
      expect(markup).toMatch(
        /data-streamdown="strong">0\.164\.0 支持 <code[^>]*data-streamdown="inline-code">feedback\/save<\/code><\/span>。之前/u,
      );
      expect(markup).not.toContain("**");
    },
  );

  it("renders unfenced SVG markup as visible XML source", () => {
    const svgSource = `<svg viewBox="0 0 24 24">
  <path d="M1 1h22v22H1z" />
</svg>`;
    const markup = renderToStaticMarkup(
      <MessageResponse>{`前文\n\n${svgSource}\n\n后文`}</MessageResponse>,
    );

    expect(markup).toContain("前文");
    expect(markup).toContain("后文");
    expect(markup).toContain('data-language="xml"');
    expect(markup).toContain("&lt;svg viewBox=&quot;0 0 24 24&quot;&gt;");
    expect(markup).toContain("&lt;path d=&quot;M1 1h22v22H1z&quot; /&gt;");
    expect(markup).not.toContain('<svg viewBox="0 0 24 24">');
  });

  it("uses the patched Mermaid release for untrusted Agent Markdown", () => {
    expect(resolveStreamdownMermaidVersion()).toBe("11.16.1");
  });

  it("uses the patched DOMPurify release for untrusted Agent Markdown", () => {
    expect(resolveStreamdownDompurifyVersion()).toBe("3.5.1");
  });

  it.each(["static", "streaming"] as const)(
    "routes Mermaid diagrams to the renderer in %s Markdown mode",
    (mode) => {
      const markup = renderToStaticMarkup(
        <MessageResponse mode={mode}>{"```mermaid\ngraph TD\nA-->B\n```"}</MessageResponse>,
      );

      expect(markup).toMatch(/animate-spin|data-streamdown="mermaid-block"/u);
      expect(markup).not.toContain('data-streamdown="code-block"');
      expect(markup).not.toContain('data-language="mermaid"');
    },
  );

  it.each([
    [
      "CSS sibling injection",
      `---
config:
  themeCSS: |-
    & + * { background:red !important; position:fixed !important; inset:0 !important; }
---
info`,
    ],
    [
      "architecture prototype pollution",
      `architecture-beta
  group mermaidPrototypePollutionMarker(cloud)[Marker]
  service a(server)[A] in __proto__
  service b(server)[B] in mermaidPrototypePollutionMarker
  a:R -- L:b`,
    ],
    [
      "XY chart infinite loop",
      `xychart
  x-axis 1 --> 1
  line [1, 2]`,
    ],
    [
      "radar chart resource exhaustion",
      `radar-beta
  axis a, b
  curve c {1, 1}
  ticks 1000000000`,
    ],
  ])("keeps malicious Mermaid input inert: %s", (_name, diagram) => {
    const markup = renderToStaticMarkup(
      <MessageResponse>{`\`\`\`mermaid\n${diagram}\n\`\`\``}</MessageResponse>,
    );

    // Mermaid 使用 strict 安全级别异步解析，SSR 阶段不得把不可信源码注入页面。
    expect(markup).not.toContain('data-streamdown="code-block"');
    expect(markup).not.toContain(diagram);
    expect(markup).not.toContain("<style");
  });

  it("renders safe external citations and rejects dangerous protocols", () => {
    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse>
            {"[OpenAI](https://openai.com)\n\n[unsafe](javascript:alert('x'))"}
          </MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain('data-inline-citation="true"');
    expect(markup).toContain('type="button"');
    expect(markup).toContain('aria-expanded="false"');
    // 来源卡片按需挂载，初始 HTML 只展示原标签；真实网址与导航由浏览器交互用例验证。
    expect(markup).not.toContain("openai.com");
    expect(markup).toContain("OpenAI");
    expect(markup).not.toContain('href="javascript:');
    expect(markup).toContain("unsafe [blocked]");
  });

  it("renders Markdown file references with the project brand treatment", () => {
    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse>
            {
              "- 修复并发冲突。[agent-provider.ts](/workspace/packages/agent-provider.ts:948)\n- 更新规范。[runtime-lifecycle.md](/workspace/.superwork/runtime-lifecycle.md:16)"
            }
          </MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain('data-file-reference="true"');
    expect(markup).not.toContain("data-file-extension");
    expect(markup).toContain("text-brand");
    expect(markup).toContain("agent-provider.ts");
    expect(markup).toContain("(line 948)");
  });

  it("将 Antigravity 本地文件 URI 渲染为文件引用并保留行号", () => {
    const markup = renderToStaticMarkup(
      <MessageResponse>
        {
          "[项目说明](file:///workspace/My%20README.md) 和 [入口](file:///C:/workspace/main.ts#L12) [远端](file://server/share/a.md)"
        }
      </MessageResponse>,
    );

    expect(markup.match(/data-file-reference="true"/gu)).toHaveLength(2);
    expect(markup).toContain("项目说明");
    expect(markup).toContain("(line 12)");
    expect(markup).toContain("远端 [blocked]");
    expect(markup).not.toContain("项目说明 [blocked]");
  });

  it("renders prompt file references with the composer token treatment", () => {
    const markup = renderWithTooltipProvider(
      <Message from="user">
        <MessageContent>
          <MessageResponse promptFileReferences onOpenFileReference={() => undefined}>
            {"请检查 @src/main.tsx，保留 `@src/raw.ts`。"}
          </MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain('data-prompt-file-reference="src/main.tsx"');
    expect(markup).toContain('aria-label="@src/main.tsx"');
    expect(markup).toContain("main.tsx");
    expect(markup).toContain("@src/raw.ts");
    expect(markup.match(/data-prompt-file-reference=/gu)).toHaveLength(1);
  });

  it("renders local Markdown file references as source preview buttons when enabled", () => {
    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse onOpenFileReference={() => undefined}>
            {"[architecture-design.md](/workspace/docs/architecture-design.md:716)"}
          </MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain('data-slot="context-menu-trigger"');
    expect(markup).toContain("cursor-pointer");
    expect(markup).toContain("hover:decoration-current");
    expect(markup).toContain('data-file-reference="true"');
    expect(markup).toContain("architecture-design.md");
    expect(markup).toContain("(line 716)");
    expect(markup).not.toContain('href="/workspace/docs/architecture-design.md:716"');
  });

  it("decodes URL-encoded UTF-8 local file references before preview", () => {
    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse onOpenFileReference={() => undefined}>
            {
              "[后续工作交接.pptx](/home/taoye/%E4%B8%8B%E8%BD%BD/AI%E9%A2%86%E8%88%AA%C2%B7%E6%99%BA%E8%A7%81%E6%9C%AA%E6%9D%A5/%E5%90%8E%E7%BB%AD%E5%B7%A5%E4%BD%9C%E4%BA%A4%E6%8E%A5.pptx)"
            }
          </MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain(
      'aria-description="/home/taoye/下载/AI领航·智见未来/后续工作交接.pptx"',
    );
    expect(markup).not.toContain("%E4%B8%8B%E8%BD%BD");
  });

  it("renders local file references containing unencoded spaces", () => {
    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse onOpenFileReference={() => undefined}>
            {"[后续工作交接.pptx](/home/taoye/下载/AI 领航/后续 工作交接.pptx)"}
          </MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain('aria-description="/home/taoye/下载/AI 领航/后续 工作交接.pptx"');
    expect(markup).toContain('data-file-reference="true"');
  });

  it("decodes UTF-8 byte runs without rewriting literal percent signs", () => {
    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse onOpenFileReference={() => undefined}>
            {
              "[后续工作交接.pptx](/home/taoye/100%完成/%E5%90%8E%E7%BB%AD%E5%B7%A5%E4%BD%9C%E4%BA%A4%E6%8E%A5.pptx)"
            }
          </MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain('aria-description="/home/taoye/100%完成/后续工作交接.pptx"');
    expect(markup).not.toContain("%E5%90%8E%E7%BB%AD");
  });

  it("renders Windows Markdown file references as source preview buttons", () => {
    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse onOpenFileReference={() => undefined}>
            {
              "[app.ts](C:/workspace/Codexly/src/app.ts:12)\n\n[server.ts](C:\\workspace\\Codexly\\src\\server.ts:24)\n\n[share.ts](\\\\server\\share\\share.ts:3)"
            }
          </MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain('data-slot="context-menu-trigger"');
    expect(markup).toContain('data-file-reference="true"');
    expect(markup).toContain("(line 12)");
    expect(markup).toContain("(line 24)");
    expect(markup).toContain("(line 3)");
    expect(markup.match(/data-file-reference="true"/g)).toHaveLength(3);
    expect(markup).toContain('aria-description="C:/workspace/Codexly/src/app.ts"');
    expect(markup).toContain('aria-description="C:/workspace/Codexly/src/server.ts"');
    expect(markup).toContain('aria-description="//server/share/share.ts"');
    expect(markup).not.toContain('href="C:/workspace/Codexly/src/app.ts:12"');
  });

  it("renders relative Markdown file references as preview buttons", () => {
    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse onOpenFileReference={() => undefined}>
            {"[guide.md](docs/guide.md:8)"}
          </MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain('data-slot="context-menu-trigger"');
    expect(markup).toContain("(line 8)");
    expect(markup).toContain('aria-description="docs/guide.md"');
  });

  it("extracts code review directives into a dedicated comments summary", () => {
    const reviewMarkdown = `发现 3 个需要修复的问题：

1. **[P1] 第一个问题**

::code-comment{title="[P1] 不要复用冲突的审批决策" body="冲突决策不能共享结果。" file="/workspace/packages/provider-codex/src/agent-provider.ts" start=939 end=941 priority=1}

2. **[P1] 第二个问题**

::code-comment{title="[P1] 落实 autoResolutionMs 的到期行为" body="请求到期后必须进入终态。" file="/workspace/packages/provider-codex/src/agent-provider.ts" start=261 end=267 priority=1}

3. **[P2] 第三个问题**

::code-comment{title="[P2] 同时清理读取期间暂存的请求" body="终态时同步清理请求。" file="/workspace/packages/provider-codex/src/agent-provider.ts" start=980 end=985 priority=2}`;

    const markup = renderToStaticMarkup(
      <Message from="assistant">
        <MessageContent>
          <MessageResponse>{reviewMarkdown}</MessageResponse>
        </MessageContent>
      </Message>,
    );

    expect(markup).toContain('data-code-comments="true"');
    expect(markup).toContain('class="my-4 overflow-hidden');
    expect(markup).toContain("3 个代码评论");
    expect(markup).toContain("不要复用冲突的审批决策");
    expect(markup).toContain("packages/provider-codex/src/agent-provider.ts:939-941");
    expect(markup).toContain(">P1</span>");
    expect(markup).toContain(">P2</span>");
    expect(markup).toMatch(/<li><button[^>]*type="button"/u);
    expect(markup).toContain("cursor-pointer");
    expect(markup).not.toContain("::code-comment");
    expect(markup).not.toContain(">冲突决策不能共享结果。<");
  });
});
