import { displayError } from "@codexly/frontend-core/action-feedback";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { List, ListTree, LoaderCircle, Ellipsis, Search, Undo2, X } from "lucide-react";
import "./inspector-git.css";
import { useSelectedEngines } from "./engine-selection.js";
import {
  applyGeneratedCommitMessage,
  type CommitFileEntry,
} from "@codexly/frontend-core/git-commit-draft";
import { createGitActionLabels } from "@codexly/frontend-core/project-git-actions";
import { GitRemoteStatus } from "./git-remote-status.js";
import { classifyGitFailure, type GitFailureKind } from "@codexly/frontend-core/git-recovery";
import { useGitOperationReceipt } from "./use-git-operation-receipt.js";
import type {
  DiscardProjectChangesRequest,
  CommitProjectChangesRequest,
  GenerateCommitMessageRequest,
  PushProjectCommitsResponse,
  PushProjectCommitsRequest,
  ProjectGitStatus,
} from "@codexly/frontend-core/git-workspace-contract";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "./dropdown-menu.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.js";
import { Button } from "./button.js";
import { GitChangesActions, GitChangesRefresh } from "./git-changes-actions.js";
import {
  buildCommitMessageRequest,
  GitCommitEditor,
  type GitWorkspaceTranslate,
} from "./git-commit-editor.js";
import { useGitCommitDraft } from "./use-git-commit-draft.js";
// 丢弃弹窗只在用户打开时加载，避免增加工作台及编辑器常驻包体。
const GitDiscardDialog = lazy(() => import("./git-discard-dialog.js"));
export function collectCommitFileEntries(
  status: Pick<ProjectGitStatus, "staged" | "unstaged">,
): readonly CommitFileEntry[] {
  const entries = new Map<string, CommitFileEntry>();
  for (const change of status.staged)
    entries.set(change.path, { path: change.path, staged: true, unstaged: false });
  for (const change of status.unstaged)
    entries.set(change.path, {
      path: change.path,
      staged: entries.has(change.path),
      unstaged: true,
    });
  return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path, "en"));
}
export type GitCommitWorkspaceProps = Readonly<{
  gitStatus: ProjectGitStatus;
  draftScope?: string;
  language?: string;
  error?: Error | null;
  isCommitting?: boolean;
  isPushing?: boolean;
  activeRemoteAction?: PushProjectCommitsRequest["action"] | null | undefined;
  isGenerating?: boolean;
  totalChanges?: number | undefined;
  complete?: boolean;
  onLoadMore?: () => void;
  isLoadingMore?: boolean;
  onDiscard?: ((request: DiscardProjectChangesRequest) => Promise<unknown>) | undefined;
  onCommit: (request: CommitProjectChangesRequest) => Promise<void>;
  onPush: () => Promise<void>;
  onGenerateMessage?:
    ((request: GenerateCommitMessageRequest, signal: AbortSignal) => Promise<string>) | undefined;
  onRefreshStatus?: (() => Promise<ProjectGitStatus>) | undefined;
  result?: Readonly<{
    commitSha: string;
    pushStatus: "not_requested" | "pushed" | "failed" | "not_configured";
    pushError: string | null;
  }> | null;
  pushResult?: PushProjectCommitsResponse | null;
  remoteResult?: PushProjectCommitsResponse | undefined;
  isInspectingRemote?: boolean;
  onOpenHistory?: (() => void) | undefined;
  onRemoteAction?: (
    request: Omit<PushProjectCommitsRequest, "expectedSnapshot">,
    failureKind?: GitFailureKind,
  ) => Promise<void>;
  t: GitWorkspaceTranslate;
  viewMode: "tree" | "list";
  onViewModeChange: (mode: "tree" | "list") => void;
  renderChanges: (
    selected: ReadonlySet<string>,
    onChange: (paths: Set<string>) => void,
    disabled: boolean,
    search: string,
    onDiscardPaths: ((paths: readonly string[]) => void) | undefined,
    primarySectionAction: ReactNode,
  ) => ReactNode;
}>;
/** 两端共用工作区；平台仅注入分页、差异读取和文件导航。 */
export function GitCommitWorkspace({
  gitStatus,
  draftScope = "repository",
  language = "zh-CN",
  error = null,
  isCommitting = false,
  isPushing = false,
  activeRemoteAction,
  isGenerating = false,
  totalChanges,
  complete = true,
  onLoadMore,
  isLoadingMore = false,
  onDiscard,
  onCommit,
  onPush,
  onGenerateMessage,
  onRefreshStatus,
  result = null,
  pushResult = null,
  remoteResult,
  isInspectingRemote = false,
  onRemoteAction,
  onOpenHistory,
  t,
  viewMode,
  onViewModeChange,
  renderChanges,
}: GitCommitWorkspaceProps) {
  const entries = useMemo(() => collectCommitFileEntries(gitStatus), [gitStatus]);
  const selectedEngines = useSelectedEngines();
  const [draft, update, clearDraft] = useGitCommitDraft(
    draftScope,
    gitStatus.snapshot,
    entries,
    complete,
  );
  const [discardRequest, setDiscardRequest] = useState<DiscardProjectChangesRequest | null>(null);
  const [search, setSearch] = useState("");
  const [operationError, setOperationError] = useState<{
    message: string;
    operation: "commit" | "generate" | "status" | NonNullable<PushProjectCommitsRequest["action"]>;
  } | null>(null);
  const [generating, setGenerating] = useState(false);
  const [refreshingChanges, setRefreshingChanges] = useState(false);
  const [commitAction, setCommitAction] = useState<CommitProjectChangesRequest["action"]>("commit");
  const busy = useRef(false);
  const generationAbort = useRef<AbortController | null>(null);
  const generationEnabled = onGenerateMessage !== undefined;
  useEffect(() => () => generationAbort.current?.abort(), [generationEnabled]);
  const gitBusy = isCommitting || isPushing || refreshingChanges || discardRequest !== null;
  const refreshAction = onRefreshStatus ? (
    <GitChangesRefresh
      disabled={gitBusy || generating || isGenerating}
      pending={refreshingChanges}
      onRefresh={() => runGit(onRefreshStatus, "status")}
      t={t}
    />
  ) : null;
  const hasChanges = (totalChanges ?? entries.length) > 0;
  const pushError = pushResult?.pushError ?? result?.pushError ?? null;
  const receipt = useGitOperationReceipt(
    draftScope,
    pushResult || result
      ? {
          head:
            pushResult?.remoteState?.head ??
            result?.commitSha ??
            remoteResult?.remoteState?.head ??
            null,
          commitSha: result?.commitSha ?? null,
          pushStatus: pushResult?.pushStatus ?? result?.pushStatus ?? "not_requested",
          failureKind: classifyGitFailure(pushError),
        }
      : null,
    remoteResult?.remoteState?.head,
  );
  const pushStatus = pushResult?.pushStatus ?? result?.pushStatus ?? receipt?.pushStatus ?? null;
  const canCommit =
    remoteResult?.remoteState?.operation !== "merge" &&
    (remoteResult?.remoteState?.conflicts.length ?? 0) === 0 &&
    !gitBusy &&
    draft.selectedPaths.size > 0 &&
    draft.message.trim() !== "";
  const runGit = async (
    operation: () => Promise<unknown>,
    action: "commit" | "status" | NonNullable<PushProjectCommitsRequest["action"]> = "push",
  ) => {
    if (busy.current) return false;
    busy.current = true;
    setOperationError(null);
    if (action === "status") setRefreshingChanges(true);
    try {
      await operation();
      return true;
    } catch (cause) {
      setOperationError({
        message: displayError(cause, language),
        operation: action,
      });
      return false;
    } finally {
      busy.current = false;
      if (action === "status") setRefreshingChanges(false);
    }
  };
  const generate = async () => {
    if (!onGenerateMessage || generationAbort.current || isGenerating || busy.current) return;
    const controller = new AbortController();
    generationAbort.current = controller;
    const requested = draft;
    setGenerating(true);
    setOperationError(null);
    try {
      const message = await onGenerateMessage(
        buildCommitMessageRequest(
          requested,
          selectedEngines?.length === 1 && selectedEngines[0] === "claude",
        ),
        controller.signal,
      );
      if (!controller.signal.aborted)
        update((current) => applyGeneratedCommitMessage(current, requested, message));
    } catch (cause) {
      if (!controller.signal.aborted)
        setOperationError({
          message: displayError(cause, language),
          operation: "generate",
        });
    } finally {
      if (generationAbort.current === controller) {
        generationAbort.current = null;
        setGenerating(false);
      }
    }
  };
  const startGeneration = () => {
    void generate();
  };
  const commit = (action: CommitProjectChangesRequest["action"]) =>
    runGit(async () => {
      setCommitAction(action);
      await onCommit({
        action,
        expectedSnapshot: gitStatus.snapshot,
        paths: [...draft.selectedPaths],
        message: draft.message,
      });
      generationAbort.current?.abort();
      generationAbort.current = null;
      setGenerating(false);
      // 只有提交完成才清理已用草稿；新出现的变更需要用户重新选择。
      clearDraft();
    }, "commit");
  if (gitStatus.repositoryMode !== "root") return null;
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden" data-slot="commit-changes-panel">
      <GitRemoteStatus
        onOpenHistory={onOpenHistory}
        branch={gitStatus.branch}
        remote={remoteResult?.remoteState}
        pushStatus={pushStatus}
        pushError={pushError}
        commitSha={result?.commitSha ?? receipt?.commitSha ?? undefined}
        savedFailureKind={receipt?.failureKind}
        busy={gitBusy}
        hasWorkingChanges={hasChanges}
        activeAction={isPushing ? (activeRemoteAction ?? "push") : null}
        actionError={
          operationError?.message ?? (pushError || !error ? null : displayError(error, language))
        }
        failureOperation={operationError?.operation ?? (!pushError && error ? "status" : undefined)}
        inspecting={isInspectingRemote}
        t={t}
        onPush={() => {
          void runGit(onPush);
        }}
        {...(onRemoteAction
          ? {
              onAction: (request: Omit<PushProjectCommitsRequest, "expectedSnapshot">) =>
                runGit(
                  () => onRemoteAction(request, receipt?.failureKind),
                  request.action ?? "push",
                ),
            }
          : {})}
      />
      {discardRequest ? (
        <Suspense fallback={null}>
          <GitDiscardDialog
            request={discardRequest}
            snapshot={gitStatus.snapshot}
            busy={isCommitting || isPushing}
            language={language}
            onCancel={() => {
              setDiscardRequest(null);
            }}
            onConfirm={async () => {
              if (!onDiscard) return;
              await onDiscard(discardRequest);
              // 单文件入口不改动其他文件的勾选；批量操作同样只移除已确认的范围。
              const removed = new Set(discardRequest.paths);
              update((current) => ({
                ...current,
                selectedPaths: new Set(
                  [...current.selectedPaths].filter((path) => !removed.has(path)),
                ),
              }));
              setDiscardRequest(null);
            }}
          />
        </Suspense>
      ) : null}
      <div className="flex shrink-0 items-center gap-1 px-3 pt-2">
        <p className="min-w-0 flex-1 text-caption font-semibold tabular-nums">
          {hasChanges
            ? t("commit.selectedFiles", {
                selected: draft.selectedPaths.size,
                total: totalChanges ?? entries.length,
              })
            : t("commit.changes")}
        </p>
        {hasChanges ? null : refreshAction}
        {hasChanges ? (
          <>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  type="button"
                  aria-label={t(viewMode === "tree" ? "diff.showFileList" : "diff.showFileTree")}
                  onClick={() => {
                    onViewModeChange(viewMode === "tree" ? "list" : "tree");
                  }}
                >
                  {viewMode === "tree" ? (
                    <List className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ListTree className="size-3.5" aria-hidden="true" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {t(viewMode === "tree" ? "diff.showFileList" : "diff.showFileTree")}
              </TooltipContent>
            </Tooltip>
            {onDiscard ? (
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        type="button"
                        disabled={gitBusy}
                        aria-label={
                          language.startsWith("zh") ? "更多变更操作" : "More change actions"
                        }
                      >
                        <Ellipsis className="size-3.5" aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent>
                    {language.startsWith("zh") ? "更多变更操作" : "More change actions"}
                  </TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="end">
                  <DropdownMenuLabel>
                    {language.startsWith("zh")
                      ? `已选择 ${String(draft.selectedPaths.size)} 个文件`
                      : `${String(draft.selectedPaths.size)} files selected`}
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-danger"
                    disabled={
                      gitBusy || draft.selectedPaths.size === 0 || draft.selectedPaths.size > 500
                    }
                    onSelect={() => {
                      setDiscardRequest({
                        paths: [...draft.selectedPaths],
                        expectedSnapshot: gitStatus.snapshot,
                      });
                    }}
                  >
                    <Undo2 className="size-3.5" aria-hidden="true" />
                    {language.startsWith("zh") ? "丢弃所选变更" : "Discard selected changes"}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </>
        ) : null}
      </div>
      {hasChanges ? (
        <>
          <div className="max-h-[25%] shrink-0 space-y-2 overflow-y-auto px-3 py-2">
            <div className="inspector-git-search flex h-8 items-center gap-1.5 px-2">
              <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input
                aria-label={t("commit.searchFiles")}
                placeholder={t("commit.searchFiles")}
                className="min-w-0 flex-1 bg-transparent text-label text-foreground outline-none placeholder:text-muted-foreground"
                value={search}
                onChange={(event) => {
                  setSearch(event.currentTarget.value);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && search !== "") {
                    event.preventDefault();
                    event.stopPropagation();
                    setSearch("");
                  }
                }}
              />
              {search !== "" ? (
                <Button
                  size="embedded"
                  variant="ghost"
                  type="button"
                  className="size-5 rounded-sm text-muted-foreground hover:text-foreground"
                  aria-label={language.startsWith("zh") ? "清除筛选" : "Clear filter"}
                  onClick={() => {
                    setSearch("");
                  }}
                >
                  <X className="size-3" aria-hidden="true" />
                </Button>
              ) : null}
            </div>
            {entries.some((entry) => entry.staged && entry.unstaged) ? (
              <p className="text-caption text-muted-foreground">{t("commit.partialStaged")}</p>
            ) : null}
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {renderChanges(
              draft.selectedPaths,
              (paths) => {
                update((current) => ({
                  ...current,
                  selectedPaths: paths,
                }));
              },
              gitBusy,
              search,
              onDiscard
                ? (paths) => {
                    // 行内入口固定单个路径，不能借用默认全选的提交范围。
                    setDiscardRequest({ paths: [...paths], expectedSnapshot: gitStatus.snapshot });
                  }
                : undefined,
              refreshAction,
            )}
          </div>
          {!complete ? (
            <div className="shrink-0 border-t border-separator px-3 py-1">
              <Button
                size="sm"
                variant="ghost"
                className="w-full"
                disabled={isLoadingMore}
                onClick={onLoadMore}
                type="button"
              >
                {isLoadingMore ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
                {t("commit.loadMore")} · {entries.length} / {totalChanges ?? entries.length}
              </Button>
            </div>
          ) : null}
          <section
            className="inspector-git-footer max-h-[60%] min-h-0 shrink space-y-2 overflow-y-auto border-t border-separator px-3 py-2.5"
            data-slot="git-commit-footer"
          >
            <GitCommitEditor
              draft={draft}
              update={update}
              generating={generating || isGenerating}
              disabled={gitBusy}
              canGenerate={draft.selectedPaths.size > 0 && !gitBusy}
              onGenerate={generationEnabled ? startGeneration : undefined}
              t={t}
            />
            <GitChangesActions
              busyAction={isCommitting ? commitAction : null}
              canCommit={canCommit}
              isPending={isCommitting}
              disabled={gitBusy}
              labels={createGitActionLabels((key) => t(key))}
              onCommit={(action) => {
                void commit(action);
              }}
            />
          </section>
        </>
      ) : null}
    </div>
  );
}
