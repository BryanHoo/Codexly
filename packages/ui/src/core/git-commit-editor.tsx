import { LoaderCircle, GitCommitHorizontal } from "lucide-react";
import type { CommitDraft } from "@codexly/frontend-core/git-commit-draft";
import type { GenerateCommitMessageRequest } from "@codexly/frontend-core/git-workspace-contract";
import { Button } from "./button.js";

export type GitWorkspaceTranslate = (
  key: string,
  values?: Record<string, string | number>,
) => string;

export function buildCommitMessageRequest(
  draft: CommitDraft,
  claudeOnly: boolean,
): GenerateCommitMessageRequest {
  // 按勾选顺序读取前 500 项，提交仍使用完整的勾选范围。
  const paths: string[] = [];
  for (const path of draft.selectedPaths) {
    paths.push(path);
    if (paths.length === 500) break;
  }
  return {
    ...(claudeOnly ? { engine: "claude" as const } : {}),
    expectedSnapshot: draft.snapshot,
    paths,
  };
}

export function GitCommitEditor({
  draft,
  generating,
  disabled,
  canGenerate,
  onGenerate,
  update,
  t,
}: Readonly<{
  draft: CommitDraft;
  generating: boolean;
  disabled: boolean;
  canGenerate: boolean;
  onGenerate?: (() => void) | undefined;
  update: (transform: (draft: CommitDraft) => CommitDraft) => void;
  t: GitWorkspaceTranslate;
}>) {
  return (
    <div className="space-y-2" data-slot="git-commit-editor">
      <div className="flex items-center justify-between gap-2">
        <label className="text-label font-semibold" htmlFor="commit-message">
          {t("commit.commitMessage")}
        </label>
        {onGenerate ? (
          <div className="flex shrink-0 items-center gap-1">
            {draft.previousMessage === null ? null : (
              <Button
                size="sm"
                variant="link"
                type="button"
                onClick={() => {
                  update((current) => ({
                    ...current,
                    message: current.previousMessage ?? "",
                    previousMessage: null,
                  }));
                }}
              >
                {t("commit.undoGeneration")}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              disabled={!canGenerate || generating}
              onClick={onGenerate}
              type="button"
              aria-label={t("commit.generateMessage")}
            >
              {generating ? (
                <LoaderCircle className="size-3.5 animate-spin text-brand" aria-hidden="true" />
              ) : (
                <GitCommitHorizontal className="size-3.5 text-brand" aria-hidden="true" />
              )}
              {generating ? t("commit.generatingMessage") : t("commit.generateMessage")}
            </Button>
          </div>
        ) : null}
      </div>
      <textarea
        id="commit-message"
        aria-label={t("commit.commitMessage")}
        className="inspector-commit-textarea block min-h-14 w-full resize-none px-2.5 py-2 text-label leading-5 text-foreground outline-none placeholder:text-muted-foreground focus-visible:shadow-focus"
        rows={2}
        maxLength={10_000}
        disabled={disabled}
        placeholder={t("commit.messagePlaceholder")}
        value={draft.message}
        onChange={(event) => {
          const value = event.currentTarget.value;
          update((current) => ({
            ...current,
            // 单一输入框直接保存全文，保留旧草稿及 AI 结果中的换行，避免隐藏内容被误提交。
            message: value,
            previousMessage: null,
          }));
        }}
      />
    </div>
  );
}
