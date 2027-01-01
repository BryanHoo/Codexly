import "@codexly/workbench/i18n";
import {
  ComposerProjectPathButton,
  ComposerProjectRootControls,
} from "@codexly/workbench/views/composer-project-root-controls";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import {
  ComposerBranchSwitcher,
  resolveComposerGitSwitchTargets,
} from "@codexly/workbench/views/composer-branch-switcher";
import { ComposerApprovalControls } from "@codexly/workbench/views/workbench-composer-approval-controls";
import { resolveQueuedPromptSummary } from "@codexly/workbench/workbench-composer-view-contracts";
import {
  ComposerFastModeButton,
  ComposerGoalStatusTag,
  ComposerModeTag,
} from "@codexly/workbench/views/workbench-composer-toolbar";

describe("WorkbenchComposerView", () => {
  it("分支弹窗只提供分支切换目标", () => {
    const targets = resolveComposerGitSwitchTargets(["main"], "main");

    expect(targets).toEqual({ branches: [] });
  });

  it("仅渲染 CLI 对外提供的审批选项", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerApprovalControls
          disabled={false}
          onSettingsChange={() => undefined}
          sandboxModeSelectable
          settings={{
            approvalPolicy: {
              granular: {
                mcp_elicitations: true,
                request_permissions: true,
                rules: true,
                sandbox_approval: true,
                skill_approval: true,
              },
            },
            approvalsReviewer: "user",
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
            sandboxMode: "workspace-write",
          }}
        />
      </TooltipProvider>,
    );

    expect(markup).toContain('aria-label="批准模式"');
    expect(markup).toContain('aria-label="沙盒模式"');
    expect(markup).toContain('aria-haspopup="menu"');
    expect(markup).toContain('value="on-request"');
    expect(markup).toContain("按需审批");
    expect(markup).not.toContain("<select");
    expect(markup).not.toContain('data-approve-for-me=""');
  });

  it("渲染可切换的快速模式按钮", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerFastModeButton disabled={false} enabled onChange={() => undefined} />
      </TooltipProvider>,
    );

    expect(markup).toContain('aria-label="关闭快速模式"');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain('data-fast-mode=""');
  });

  it("渲染可取消的计划模式标签", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerModeTag disabled={false} mode="plan" onRemove={() => undefined} />
      </TooltipProvider>,
    );

    expect(markup).toContain('data-plan-mode=""');
    expect(markup).toContain('aria-label="取消计划模式"');
    expect(markup).toContain("计划");
  });

  it("渲染可取消的 Goal 模式标签", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerModeTag disabled={false} mode="goal" onRemove={() => undefined} />
      </TooltipProvider>,
    );

    expect(markup).toContain('data-goal-mode=""');
    expect(markup).toContain('aria-label="取消目标模式"');
    expect(markup).toContain("目标");
    expect(markup).toContain("group-hover/composer-mode:opacity-100");
  });

  it("Goal 创建后按持久状态更新输入框标签", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerGoalStatusTag
          goal={{
            createdAt: "2026-08-25T00:00:00.000Z",
            objective: "完成官方 Goal 对接",
            status: "paused",
            timeUsedSeconds: 60,
            tokenBudget: 10_000,
            tokensUsed: 2_000,
            updatedAt: "2026-08-25T00:01:00.000Z",
          }}
        />
      </TooltipProvider>,
    );

    expect(markup).toContain('data-goal-status="paused"');
    expect(markup).toContain("目标已暂停");
    expect(markup).toContain("完成官方 Goal 对接");
    expect(markup).not.toContain("lucide-x");
  });

  it("Goal 完成后不再在新一轮输入框中显示状态", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerGoalStatusTag
          goal={{
            createdAt: "2026-08-25T00:00:00.000Z",
            objective: "完成官方 Goal 对接",
            status: "complete",
            timeUsedSeconds: 120,
            tokenBudget: 10_000,
            tokensUsed: 4_000,
            updatedAt: "2026-08-25T00:02:00.000Z",
          }}
        />
      </TooltipProvider>,
    );

    expect(markup).toBe("");
  });

  it("优先展示队列文本、Skill 和附件摘要", () => {
    const basePrompt = { files: [], id: "queue-1", skills: [], status: "queued" } as const;

    expect(resolveQueuedPromptSummary({ ...basePrompt, text: "继续修复" }, "1 个附件")).toBe(
      "继续修复",
    );
    expect(
      resolveQueuedPromptSummary(
        {
          ...basePrompt,
          skills: [
            {
              description: "检查代码",
              displayName: "Review",
              id: "review",
              name: "review",
              scope: "system",
            },
          ],
          text: "",
        },
        "1 个附件",
      ),
    ).toBe("$review");
    expect(resolveQueuedPromptSummary({ ...basePrompt, text: "" }, "1 个附件")).toBe("1 个附件");
  });

  it("将根仓库当前分支渲染为可访问的切换触发器", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerBranchSwitcher
          creatingBranch={undefined}
          gitStatus={{
            baseBranches: ["origin/main", "main"],
            branch: "feat/review",
            branches: ["feat/review", "main"],
            repositoryMode: "root",
            snapshot: "a".repeat(64),
            staged: [],
            unstaged: [],
          }}
          onBranchChange={() => undefined}
          onBranchCreate={() => Promise.resolve(true)}
          switchingBranch={undefined}
        />
      </TooltipProvider>,
    );

    expect(markup).toContain('aria-label="切换分支，当前分支 feat/review"');
    expect(markup).toContain("feat/review");
  });

  it("子仓库模式不展示分支状态或切换按钮", () => {
    const markup = renderToStaticMarkup(
      <ComposerBranchSwitcher
        creatingBranch={undefined}
        gitStatus={{
          baseBranches: [],
          branch: null,
          branches: [],
          repositoryMode: "children",
          snapshot: "a".repeat(64),
          staged: [],
          unstaged: [],
        }}
        onBranchChange={() => undefined}
        onBranchCreate={() => Promise.resolve(true)}
        switchingBranch={undefined}
      />,
    );

    expect(markup).toBe("");
    expect(markup).not.toContain("<button");
  });

  it("非 Git 项目不展示分支状态", () => {
    const markup = renderToStaticMarkup(
      <ComposerBranchSwitcher
        creatingBranch={undefined}
        gitStatus={{
          baseBranches: [],
          branch: null,
          branches: [],
          repositoryMode: "none",
          snapshot: "a".repeat(64),
          staged: [],
          unstaged: [],
        }}
        onBranchChange={() => undefined}
        onBranchCreate={() => Promise.resolve(true)}
        switchingBranch={undefined}
      />,
    );

    expect(markup).toBe("");
  });

  it("将项目路径渲染为带 Tooltip 的文件夹打开按钮", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerProjectPathButton
          disabled={false}
          onOpen={() => undefined}
          projectPath="/workspace/Codexly"
        />
      </TooltipProvider>,
    );

    expect(markup).toContain('data-slot="tooltip-trigger"');
    expect(markup).toContain('aria-label="在系统文件夹中打开"');
    expect(markup).toContain('data-variant="ghost"');
    expect(markup).toContain("h-6");
    expect(markup).toContain("w-fit");
    expect(markup).toContain("max-w-full");
    expect(markup).toContain("text-caption");
    expect(markup).toContain("hover:bg-control-hover");
    expect(markup).toContain("size-3");
    expect(markup).toContain("/workspace/Codexly");
    expect(markup).not.toContain("flex-1");
    expect(markup).not.toContain('title="/workspace/Codexly"');
  });

  it("将主目录切换器与项目路径放在同一底部控件中", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerProjectRootControls
          onOpen={() => undefined}
          onRootChange={() => undefined}
          projectPath="/workspace/primary"
          projectPathOpenDisabled={false}
          roots={[
            { id: "root-primary", path: "/workspace/primary" },
            { id: "root-secondary", path: "/workspace/secondary" },
          ]}
          selectedRootId="root-primary"
        />
      </TooltipProvider>,
    );

    expect(markup).toContain('data-composer-project-root-controls=""');
    expect(markup).toContain('aria-label="在系统文件夹中打开"');
    expect(markup).toContain('aria-label="选择项目目录"');
    expect(markup).toContain('data-size="toolbar"');
    expect(markup.indexOf('aria-label="选择项目目录"')).toBeLessThan(
      markup.indexOf('aria-label="在系统文件夹中打开"'),
    );
  });

  it("没有宿主文件管理器能力时隐藏项目路径打开按钮", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <ComposerProjectRootControls
          onOpen={() => undefined}
          onRootChange={() => undefined}
          projectPath="/workspace/primary"
          projectPathOpenAvailable={false}
          projectPathOpenDisabled
          roots={[
            { id: "root-primary", path: "/workspace/primary" },
            { id: "root-secondary", path: "/workspace/secondary" },
          ]}
          selectedRootId="root-primary"
        />
      </TooltipProvider>,
    );

    expect(markup).not.toContain('aria-label="在系统文件夹中打开"');
    expect(markup).toContain('aria-label="选择项目目录"');
  });
});
