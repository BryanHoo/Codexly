import { AccessContext } from "@codexly/workbench/access-context";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  WorkbenchInspector,
  renderInspectorMarkup,
  gitStatus,
} from "./workbench-inspector.test-support.js";

describe("WorkbenchInspector sources", () => {
  it("shows a non-blocking retry status and offers a manual refresh after Git detection fails", () => {
    const projectMarkup = renderInspectorMarkup(
      <WorkbenchInspector
        gitStatus={gitStatus}
        gitStatusError={new Error("not a git repository")}
        onOpenProjectFile={() => undefined}
        onRefreshGitStatus={() => undefined}
        projectName="Codexly"
        projectPath="/workspace/Codexly"
      />,
    );
    expect(projectMarkup).toContain("Git 变更刷新失败，正在自动重试");
    expect(projectMarkup).toContain("2 个文件");
    expect(projectMarkup).toContain("手动刷新");
    expect(projectMarkup).toContain('aria-label="手动刷新 Git 变更"');
  });

  it("renders the project file tree root loading state", () => {
    const loadingMarkup = renderInspectorMarkup(
      <WorkbenchInspector
        onOpenProjectFile={() => undefined}
        projectName="Codexly"
        projectPath="/workspace/Codexly"
      />,
    );
    expect(loadingMarkup).toContain('aria-label="正在读取项目文件..."');
    expect(loadingMarkup).toContain("Codexly");
    expect(loadingMarkup).toContain("animate-spin");
  });

  it("lists every subagent in context and exposes output dialog triggers", () => {
    const markup = renderInspectorMarkup(
      <WorkbenchInspector
        onOpenSubagent={() => undefined}
        projectName="Codexly"
        projectPath="/workspace/Codexly"
        subagents={[
          {
            model: "gpt-5.6-sol",
            nickname: "前端分析",
            reasoningEffort: "high",
            status: "running",
            taskId: "child-frontend",
          },
          {
            nickname: "协议检查",
            status: "completed",
            taskId: "child-protocol",
          },
        ]}
        tab="context"
        taskId="task-1"
      />,
    );

    expect(markup).toContain('aria-label="子代理"');
    expect(markup).toContain("2 个子代理");
    expect(markup).toContain("前端分析");
    expect(markup).toContain("协议检查");
    expect(markup).not.toContain(">child-frontend<");
    expect(markup).not.toContain(">child-protocol<");
    expect(markup).not.toContain("检查前端实现");
    expect(markup).toContain("GPT-5.6-Sol · high");
    expect(markup).toContain('data-status="in_progress"');
    expect(markup).toContain('data-status="completed"');
    expect(markup).toContain('aria-haspopup="dialog"');
    expect(markup).toContain('aria-label="查看子代理 前端分析 的输出"');
  });

  it("limits context sources to five rows and hides an empty source module", () => {
    const skills = Array.from({ length: 6 }, (_, index) => ({
      description: `Skill description ${String(index + 1)}`,
      displayName: `Skill ${String(index + 1)}`,
      id: `skill-${String(index + 1)}`,
      name: `skill-${String(index + 1)}`,
      scope: "repo" as const,
    }));
    const markup = renderInspectorMarkup(
      <WorkbenchInspector
        projectName="Codexly"
        projectPath="/workspace/Codexly"
        skills={skills}
        tab="context"
        task={{
          turns: [
            {
              completedAt: "2026-08-26T10:01:00.000Z",
              error: null,
              id: "turn-sources",
              items: [
                {
                  id: "message-sources",
                  role: "user",
                  skills: skills.map((skill) => ({ name: skill.name })),
                  text: "使用多个 Skill",
                  type: "message",
                },
              ],
              startedAt: "2026-08-26T10:00:00.000Z",
              status: "completed",
            },
          ],
        }}
        taskId="task-1"
      />,
    );
    const emptyMarkup = renderInspectorMarkup(
      <WorkbenchInspector
        projectName="Codexly"
        projectPath="/workspace/Codexly"
        tab="context"
        task={{ turns: [] }}
        taskId="task-1"
      />,
    );

    expect(markup.match(/data-inspector-source-row=/gu)).toHaveLength(5);
    expect(markup).toContain("Skill 5");
    expect(markup).not.toContain("Skill 6");
    expect(markup).toContain(">显示更多</button>");
    expect(emptyMarkup).not.toContain('aria-label="来源"');
  });

  it("positions source tooltips above their rows", () => {
    const sourceModule = readFileSync(
      new URL(
        "../../../../../../packages/workbench/src/views/workbench-inspector-sources.tsx",
        import.meta.url,
      ),
      "utf8",
    );
    expect(sourceModule).toContain('<TooltipContent side="top">{source.tooltip}</TooltipContent>');
  });

  it("reuses timeline image preview and file download actions for attachment sources", () => {
    const inspector = (
      <WorkbenchInspector
        projectId="project one"
        projectName="Codexly"
        projectPath="/workspace/Codexly"
        tab="context"
        task={{
          turns: [
            {
              completedAt: "2026-08-11T10:01:00.000Z",
              error: null,
              id: "turn-1",
              items: [
                {
                  attachments: [
                    {
                      id: "office",
                      kind: "file",
                      mediaType: "application/octet-stream",
                      name: "report.xlsx",
                      size: 1234,
                    },
                    {
                      id: "image/1",
                      kind: "image",
                      mediaType: "image/png",
                      name: "layout.png",
                      size: 1024,
                    },
                    {
                      id: "text/1",
                      kind: "text",
                      mediaType: "text/plain",
                      name: "notes.txt",
                      size: 128,
                    },
                    {
                      id: "file/1",
                      kind: "file",
                      mediaType: "application/pdf",
                      name: "report.pdf",
                      size: 2048,
                    },
                  ],
                  id: "message-1",
                  role: "user",
                  text: "检查附件",
                  type: "message",
                },
              ],
              startedAt: "2026-08-11T10:00:00.000Z",
              status: "completed",
            },
          ],
        }}
        taskId="task/1"
      />
    );
    const markup = renderInspectorMarkup(inspector);
    expect(markup).toContain('aria-label="打开附件 report.xlsx"');
    const remote = renderInspectorMarkup(
      <AccessContext
        value={{
          error: null,
          loading: false,
          pairing: false,
          status: { version: 1, authenticated: true, mode: "lan" },
          retry: vi.fn(),
          logout: vi.fn(),
          pair: vi.fn(),
        }}
      >
        {inspector}
      </AccessContext>,
    );
    expect(remote).toContain('download="report.xlsx"');
    expect(remote).toContain('href="/v1/projects/project%20one/tasks/task%2F1/attachments/office"');
    expect(remote).not.toContain('data-attachment-open="system"');

    expect(markup).toContain('aria-label="查看图片 layout.png"');
    expect(markup).toContain('data-message-attachment="image"');
    expect(markup).toContain('aria-label="打开附件 notes.txt"');
    expect(markup).toContain('data-attachment-open="source"');
    expect(markup).toContain('aria-label="report.pdf"');
    expect(markup).toContain('data-message-attachment="pdf"');
    expect(markup).not.toContain(" download=");
    expect(markup).not.toContain('aria-label="下载附件');
  });
});
