import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EmptyTimeline } from "./empty-timeline.js";
import { Suggestion, Suggestions } from "./suggestion.js";

describe("Suggestions and EmptyTimeline", () => {
  it("renders shadcn AI Elements suggestion chips with accessible group semantics", () => {
    const html = renderToStaticMarkup(
      <Suggestions label="快捷建议">
        <Suggestion
          label="理解项目架构"
          onClick={vi.fn()}
          suggestion="请帮我梳理当前项目的目录结构、核心模块与数据流。"
        />
      </Suggestions>,
    );

    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="快捷建议"');
    expect(html).toContain('data-slot="suggestions"');
    expect(html).toContain('data-slot="suggestion"');
    expect(html).toContain("理解项目架构");
  });

  it("renders shared EmptyTimeline with emblem, project switcher, chevron hint, and suggestions", () => {
    const html = renderToStaticMarkup(
      <EmptyTimeline
        labels={{
          conversation: "会话内容",
          emptyAfter: "中做些什么？",
          emptyBefore: "我们应该在",
          selectProject: "选择新聊天项目",
          suggestions: "快捷开始",
        }}
        onProjectChange={vi.fn()}
        onSelectSuggestion={vi.fn()}
        options={[
          { id: "temporary", name: "临时任务" },
          { id: "codexly", name: "Codexly" },
        ]}
        selectedOptionId="codexly"
        suggestions={[
          {
            id: "review",
            kind: "review",
            label: "审查未提交变更",
            prompt: "请审查当前仓库未提交的代码变更并指出潜在风险。",
          },
        ]}
      />,
    );

    expect(html).toContain('data-slot="empty-timeline-emblem"');
    expect(html).toContain('<select aria-label="选择新聊天项目"');
    expect(html).toContain('<option value="temporary">临时任务</option>');
    expect(html).toContain('<option value="codexly" selected="">Codexly</option>');
    expect(html).toContain('data-slot="suggestions"');
    expect(html).toContain("审查未提交变更");
  });

  it("omits suggestions when list is empty or no selection handler is supplied", () => {
    const html = renderToStaticMarkup(
      <EmptyTimeline
        labels={{
          conversation: "Conversation",
          emptyAfter: "?",
          emptyBefore: "What should we do in",
          selectProject: "Select a project for the new chat",
          suggestions: "Quick start",
        }}
        onProjectChange={vi.fn()}
        options={[{ id: "codexly", name: "Codexly" }]}
        selectedOptionId="codexly"
        suggestions={[]}
      />,
    );

    expect(html).not.toContain('data-slot="suggestions"');
  });
});
