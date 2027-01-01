import { TooltipLabel } from "./tooltip.js";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import type {
  AgentAttachmentUploadResponse,
  HostFileKind,
  HostFileListing,
} from "@codexly/protocol";
import { useQueries, useQuery } from "@tanstack/react-query";
import { FilePlus2, ImagePlus, LoaderCircle, RotateCcw } from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { FileTree, FileTreeFile, FileTreeFolder } from "../agent/file-tree.js";
import type { PromptInputAttachment } from "../agent/prompt-input-context.js";
import { Button } from "./button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog.js";
import { FilesystemPickerToolbar } from "./filesystem-picker-toolbar.js";
import { resolveIdempotencyAttempt, type IdempotencyAttempt } from "./idempotency-attempt.js";

export type HostFileDirectoryState = Readonly<{
  data?: HostFileListing;
  error: Error | null;
  isFetching: boolean;
  path: string;
}>;

type HostFileNodesProps = Readonly<{
  t: (key: string) => string;
  directoryStates: ReadonlyMap<string, HostFileDirectoryState>;
  entries: HostFileListing["entries"];
  expandedPaths: Set<string>;
  onRetry: (path: string) => void;
}>;

function HostFileNodes({
  t,
  directoryStates,
  entries,
  expandedPaths,
  onRetry,
}: HostFileNodesProps) {
  return entries.map((entry) => {
    if (entry.type === "file") {
      return (
        <FileTreeFile
          key={entry.path}
          modifiedAtMs={entry.modifiedAtMs}
          name={entry.name}
          path={entry.path}
        />
      );
    }
    const state = directoryStates.get(entry.path);
    const isExpanded = expandedPaths.has(entry.path);
    return (
      <FileTreeFolder
        key={entry.path}
        modifiedAtMs={entry.modifiedAtMs}
        name={entry.name}
        path={entry.path}
        trailing={
          isExpanded && state?.isFetching === true ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
          ) : undefined
        }
      >
        {!isExpanded ? null : state?.error !== null && state?.error !== undefined ? (
          <div className="flex min-h-9 items-center justify-between gap-2 px-2 py-1">
            <p className="min-w-0 text-caption text-danger" role="alert">
              {t("hostAttachmentPicker.loadBranchError")}
            </p>
            <Button
              className="shrink-0"
              onClick={() => {
                onRetry(entry.path);
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              <RotateCcw aria-hidden="true" data-icon="inline-start" />
              {t("actions.retry")}
            </Button>
          </div>
        ) : state?.data === undefined ? (
          <p className="px-2 py-1.5 text-caption text-muted-foreground" role="status">
            {t("hostAttachmentPicker.loadingBranch")}
          </p>
        ) : state.data.entries.length === 0 ? (
          <p className="px-2 py-1.5 text-caption text-muted-foreground">
            {t("hostAttachmentPicker.empty")}
          </p>
        ) : (
          <HostFileNodes
            t={t}
            directoryStates={directoryStates}
            entries={state.data.entries}
            expandedPaths={expandedPaths}
            onRetry={onRetry}
          />
        )}
      </FileTreeFolder>
    );
  });
}

type HostFileTreeProps = Readonly<{
  t: (key: string) => string;
  directoryStates: readonly HostFileDirectoryState[];
  expandedPaths: Set<string>;
  listing: HostFileListing;
  onExpandedChange: (paths: Set<string>) => void;
  onRetry: (path: string) => void;
  onSelect: (path: string) => void;
  selectedPath?: string;
}>;

export function HostFileTree({
  t,
  directoryStates,
  expandedPaths,
  listing,
  onExpandedChange,
  onRetry,
  onSelect,
  selectedPath,
}: HostFileTreeProps) {
  const directoryStateMap = useMemo(
    () => new Map(directoryStates.map((state) => [state.path, state])),
    [directoryStates],
  );
  return (
    <FileTree
      aria-label={t("hostAttachmentPicker.treeLabel")}
      expanded={expandedPaths}
      onExpandedChange={onExpandedChange}
      onSelect={onSelect}
      {...(selectedPath === undefined ? {} : { selectedPath })}
    >
      <HostFileNodes
        t={t}
        directoryStates={directoryStateMap}
        entries={listing.entries}
        expandedPaths={expandedPaths}
        onRetry={onRetry}
      />
    </FileTree>
  );
}

type HostAttachmentPickerDialogProps = Readonly<{
  client: {
    listHostFiles(
      kind: HostFileKind,
      path: string | undefined,
      options: { signal: AbortSignal; includeHidden: boolean; projectId: string },
    ): Promise<HostFileListing>;
    importHostAttachment(
      projectId: string,
      kind: HostFileKind,
      path: string,
      options: { idempotencyKey: string },
    ): Promise<AgentAttachmentUploadResponse>;
    getProjectAttachmentUrl(projectId: string, id: string): string;
  };
  t: (key: string) => string;
  onError: (error: unknown) => void;
  kind: HostFileKind;
  onAdd: (attachment: PromptInputAttachment) => void;
  onClose: () => void;
  projectId: string;
}>;

export function HostAttachmentPickerDialog({
  t,
  onError,
  client,
  kind,
  onAdd,
  onClose,
  projectId,
}: HostAttachmentPickerDialogProps) {
  const [rootPath, setRootPath] = useState<string>();
  const [pathDraft, setPathDraft] = useState<string>();
  const [includeHidden, setIncludeHidden] = useState(false);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const [selectedPath, setSelectedPath] = useState<string>();
  const [isImporting, setIsImporting] = useState(false);
  const importLockRef = useRef(false);
  const importAttemptRef = useRef<IdempotencyAttempt | undefined>(undefined);
  const rootQuery = useQuery({
    queryFn: ({ signal }) =>
      client.listHostFiles(kind, rootPath, { includeHidden, projectId, signal }),
    queryKey: ["host-files", projectId, kind, rootPath ?? null, includeHidden] as const,
    staleTime: 30_000,
  });
  const listing = rootQuery.data;
  const expandedDirectoryPaths = useMemo(() => [...expandedPaths], [expandedPaths]);
  const directoryQueries = useQueries({
    queries: expandedDirectoryPaths.map((path) => ({
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        client.listHostFiles(kind, path, { includeHidden, projectId, signal }),
      queryKey: ["host-files", projectId, kind, path, includeHidden] as const,
      staleTime: 30_000,
    })),
  });
  const directoryStates = expandedDirectoryPaths.map<HostFileDirectoryState>((path, index) => {
    const query = directoryQueries[index];
    return {
      ...(query?.data === undefined ? {} : { data: query.data }),
      error: query?.error ?? null,
      isFetching: query?.isFetching ?? false,
      path,
    };
  });
  const filePaths = useMemo(
    () =>
      new Set(
        [listing, ...directoryStates.map((state) => state.data)]
          .filter((value): value is HostFileListing => value !== undefined)
          .flatMap((value) =>
            value.entries.flatMap((entry) =>
              entry.type === (kind === "directory" ? "directory" : "file") ? [entry.path] : [],
            ),
          ),
      ),
    [directoryStates, kind, listing],
  );
  // 列表刷新或收起分支后，已不可见的选择不能继续提交，也不能悄悄改为当前根目录。
  const attachmentPath =
    selectedPath === undefined
      ? kind === "directory"
        ? listing?.path
        : undefined
      : filePaths.has(selectedPath)
        ? selectedPath
        : undefined;
  const displayedPath = pathDraft ?? rootPath ?? listing?.path ?? "";

  const navigateToRoot = (path: string) => {
    // 切换浏览根目录时丢弃上一层的选择，避免确认不可见文件。
    setRootPath(path);
    setPathDraft(undefined);
    setExpandedPaths(new Set());
    setSelectedPath(undefined);
  };
  const navigateToParent = () => {
    if (listing?.parentPath) navigateToRoot(listing.parentPath);
  };
  const navigateToPath = () => {
    const path = displayedPath.trim();
    if (path) navigateToRoot(path);
  };
  const toggleHiddenFiles = () => {
    setIncludeHidden((current) => !current);
    setSelectedPath(undefined);
  };
  const importSelectedFile = async () => {
    if (attachmentPath === undefined || importLockRef.current) return;
    importLockRef.current = true;
    setIsImporting(true);
    // 同一路径失败重试必须复用幂等键，切换文件后再创建新的导入尝试。
    const attempt = resolveIdempotencyAttempt(
      importAttemptRef.current,
      `${projectId}:${kind}:${attachmentPath}`,
    );
    importAttemptRef.current = attempt;
    try {
      const response = await client.importHostAttachment(projectId, kind, attachmentPath, {
        idempotencyKey: attempt.key,
      });
      if (response.attachment.kind !== kind) {
        throw new TypeError("Imported attachment kind does not match the selection");
      }
      const attachment =
        kind === "image"
          ? { ...response.attachment, detail: "auto" as const }
          : response.attachment;
      onAdd({
        attachment,
        ...attachment,
        previewUrl:
          kind === "image" ? client.getProjectAttachmentUrl(projectId, response.attachment.id) : "",
        source: "host",
      });
      importAttemptRef.current = undefined;
    } catch (error) {
      onError(error);
    } finally {
      importLockRef.current = false;
      setIsImporting(false);
    }
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !isImporting) onClose();
      }}
      open
    >
      <DialogContent
        closeLabel={t("actions.close")}
        closeDisabled={isImporting}
        aria-labelledby="host-attachment-picker-title"
        className="grid h-[min(84dvh,42rem)] max-w-2xl grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0"
        onEscapeKeyDown={(event) => {
          if (isImporting) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (isImporting) event.preventDefault();
        }}
      >
        <DialogHeader className="px-4 pb-3 pt-4 sm:px-5 sm:pt-5">
          <DialogTitle id="host-attachment-picker-title">
            {t(
              kind === "image"
                ? "hostAttachmentPicker.imageTitle"
                : kind === "directory"
                  ? "conversation:agentComponents.chooseHostDirectory"
                  : "hostAttachmentPicker.fileTitle",
            )}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t("hostAttachmentPicker.description")}
          </DialogDescription>
        </DialogHeader>

        <FilesystemPickerToolbar
          disabled={isImporting}
          includeHidden={includeHidden}
          labels={{
            filesystemRoot: t("hostAttachmentPicker.filesystemRoot"),
            goToPath: t("hostAttachmentPicker.goToPath"),
            hideHidden: t("hostAttachmentPicker.hideHidden"),
            parent: t("hostAttachmentPicker.parent"),
            pathLabel: t("hostAttachmentPicker.pathLabel"),
            pathPlaceholder: t("hostAttachmentPicker.pathPlaceholder"),
            showHidden: t("hostAttachmentPicker.showHidden"),
          }}
          listing={listing}
          onNavigateParent={navigateToParent}
          onNavigatePath={navigateToPath}
          onNavigateRoot={navigateToRoot}
          onPathChange={setPathDraft}
          onToggleHidden={toggleHiddenFiles}
          path={displayedPath}
        />

        <div className="min-h-0 overflow-y-auto px-3 py-2 sm:px-4">
          {rootQuery.isPending ? (
            <p
              className="flex min-h-32 items-center justify-center gap-2 text-body-small text-muted-foreground"
              role="status"
            >
              <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
              {t("hostAttachmentPicker.loading")}
            </p>
          ) : rootQuery.error !== null ? (
            <div className="flex min-h-32 flex-col items-center justify-center gap-3 text-center">
              <p className="text-body-small text-danger" role="alert">
                {t("hostAttachmentPicker.loadError")}
              </p>
              <Button onClick={() => void rootQuery.refetch()} type="button" variant="outline">
                <RotateCcw aria-hidden="true" data-icon="inline-start" />
                {t("actions.retry")}
              </Button>
            </div>
          ) : listing === undefined ? null : listing.entries.length === 0 ? (
            <p className="grid min-h-32 place-items-center text-body-small text-muted-foreground">
              {t("hostAttachmentPicker.empty")}
            </p>
          ) : (
            <HostFileTree
              t={t}
              directoryStates={directoryStates}
              expandedPaths={expandedPaths}
              listing={listing}
              onExpandedChange={setExpandedPaths}
              onRetry={(path) => {
                const index = expandedDirectoryPaths.indexOf(path);
                void directoryQueries[index]?.refetch();
              }}
              onSelect={(path) => {
                if (filePaths.has(path)) {
                  setSelectedPath(path);
                }
              }}
              {...(selectedPath === undefined ? {} : { selectedPath })}
            />
          )}
        </div>

        <div className="flex flex-col gap-3 border-t border-separator bg-raised px-4 py-3 sm:flex-row sm:items-center sm:px-5">
          <div className="flex min-w-0 flex-1 flex-col gap-1 sm:max-w-80">
            <TooltipLabel tip={formatDisplayPath(attachmentPath)}>
              <p aria-live="polite" className="truncate font-mono text-caption text-foreground">
                {formatDisplayPath(attachmentPath) ?? t("hostAttachmentPicker.noSelection")}
              </p>
            </TooltipLabel>
          </div>
          <DialogFooter className="w-full flex-col-reverse sm:w-auto sm:flex-row">
            <Button
              className="w-full sm:w-auto"
              size="touch"
              disabled={isImporting}
              onClick={onClose}
              type="button"
              variant="outline"
            >
              {t("actions.cancel")}
            </Button>
            <Button
              className="w-full sm:w-auto"
              size="touch"
              disabled={attachmentPath === undefined || isImporting}
              onClick={() => void importSelectedFile()}
              type="button"
            >
              {isImporting ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="animate-spin"
                  data-icon="inline-start"
                />
              ) : kind === "image" ? (
                <ImagePlus aria-hidden="true" data-icon="inline-start" />
              ) : (
                <FilePlus2 aria-hidden="true" data-icon="inline-start" />
              )}
              {t(
                isImporting
                  ? "hostAttachmentPicker.importing"
                  : kind === "directory"
                    ? "conversation:agentComponents.addDirectory"
                    : "hostAttachmentPicker.add",
              )}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
