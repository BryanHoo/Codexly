import { FileCode2, FileDiff, Files, GitCommitHorizontal, PanelRightClose, X } from "lucide-react";
import { workbenchInspectorTabIcons as tabIcons } from "@codexly/ui/core/workbench-inspector-toggle";
import { Tabs } from "radix-ui";
import { useEffect, useRef } from "react";

import { i18n } from "../../../i18n/i18n.js";
import {
  documentTabId,
  type InspectorDocument,
} from "@codexly/ui/core/workbench-inspector-documents";
import { Button } from "../../../shared/components/core/button.js";
import {
  TooltipLabel,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";

import type { WorkbenchInspectorTab } from "@codexly/workbench/workbench-inspector-activation";
export type { WorkbenchInspectorTab } from "@codexly/workbench/workbench-inspector-activation";

export function WorkbenchInspectorTabs({
  activeTab,
  availableTabs,
  documents = [],
  onCloseDocument,
  onTabChange,
}: Readonly<{
  activeTab: WorkbenchInspectorTab;
  availableTabs: readonly WorkbenchInspectorTab[];
  documents?: readonly InspectorDocument[];
  onCloseDocument?: (id: string) => void;
  onTabChange: (tab: WorkbenchInspectorTab) => void;
}>) {
  const activeTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // 将当前标签置于视口中间，让左右相邻标签即使原先完全隐藏也能露出一部分。
    activeTriggerRef.current?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [activeTab]);
  const documentsByTab = new Map<string, InspectorDocument>(
    documents.map((document) => [documentTabId(document.id), document]),
  );
  return (
    <Tabs.List asChild aria-label={i18n.t("inspector.title", { ns: "conversation" })}>
      <div className="workbench-inspector-tab-list flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
        {availableTabs.map((value) => {
          const document = documentsByTab.get(value);
          const Icon =
            document?.kind === "diff"
              ? FileDiff
              : document?.kind === "review"
                ? Files
                : document?.kind === "commit"
                  ? GitCommitHorizontal
                  : document !== undefined
                    ? FileCode2
                    : tabIcons[value as keyof typeof tabIcons];
          const isClosableDocument = document !== undefined && onCloseDocument !== undefined;
          const label =
            document === undefined
              ? i18n.t(`inspector.${value}`, { ns: "conversation" })
              : document.kind === "review"
                ? i18n.t("diff.reviewTitle", { ns: "workbench" })
                : document.kind === "commit"
                  ? document.commit.title
                  : document.kind === "diff"
                    ? `Diff: ${document.change.path.split(/[\\/]/u).at(-1) ?? document.change.path}`
                    : document.reference.path.split(/[\\/]/u).at(-1);
          return (
            <div
              {...(isClosableDocument
                ? {
                    "aria-label": i18n.t("inspector.file", { ns: "conversation" }),
                    role: "group",
                  }
                : {})}
              className="inspector-tab-group relative flex shrink-0 items-center"
              key={value}
            >
              <Tabs.Trigger asChild value={value}>
                <TooltipLabel
                  tip={
                    document === undefined
                      ? undefined
                      : document.kind === "review" || document.kind === "commit"
                        ? label
                        : document.kind === "diff"
                          ? document.change.path
                          : document.reference.path
                  }
                >
                  <Button
                    className={`inspector-tab rounded-control ${isClosableDocument ? "pr-6" : ""} ${
                      activeTab === value ? "bg-control-hover text-foreground" : ""
                    }`}
                    onClick={() => {
                      onTabChange(value);
                    }}
                    ref={activeTab === value ? activeTriggerRef : undefined}
                    size="toolbar"
                    type="button"
                    variant="ghost"
                  >
                    <Icon aria-hidden="true" />
                    <span className="max-w-36 truncate">{label}</span>
                  </Button>
                </TooltipLabel>
              </Tabs.Trigger>
              {isClosableDocument ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      aria-label={i18n.t("inspector.closeFile", { ns: "conversation" })}
                      className="inspector-tab-close absolute right-1 size-4 rounded-sm"
                      onClick={() => {
                        onCloseDocument(document.id);
                      }}
                      size="embedded"
                      type="button"
                      variant="ghost"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {i18n.t("inspector.closeFile", { ns: "conversation" })}
                  </TooltipContent>
                </Tooltip>
              ) : null}
            </div>
          );
        })}
      </div>
    </Tabs.List>
  );
}

function InspectorCloseButton({ onClose }: Readonly<{ onClose: (() => void) | undefined }>) {
  if (onClose === undefined) return null;
  const label = i18n.t("shell.closeInspector", { ns: "workbench" });
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label={label}
          data-workbench-inspector-close=""
          onClick={onClose}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <PanelRightClose aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function WorkbenchInspectorHeader({
  activeTab,
  availableTabs,
  documents,
  onCloseDocument,
  contextOnly,
  onClose,
  onTabChange,
}: Readonly<{
  activeTab: WorkbenchInspectorTab;
  availableTabs: readonly WorkbenchInspectorTab[];
  documents?: readonly InspectorDocument[];
  onCloseDocument?: (id: string) => void;
  contextOnly: boolean;
  onClose: (() => void) | undefined;
  onTabChange: (tab: WorkbenchInspectorTab) => void;
}>) {
  if (contextOnly && availableTabs.length === 1) {
    return (
      <div className="absolute right-2 top-2 z-10 min-[1101px]:hidden">
        <InspectorCloseButton onClose={onClose} />
      </div>
    );
  }
  return (
    <div className="flex h-workbench-header w-full min-w-0 shrink-0 items-center gap-2 overflow-hidden px-2">
      <WorkbenchInspectorTabs
        activeTab={activeTab}
        availableTabs={availableTabs}
        {...(documents === undefined ? {} : { documents })}
        {...(onCloseDocument === undefined ? {} : { onCloseDocument })}
        onTabChange={onTabChange}
      />
      <div className="shrink-0 min-[1101px]:hidden">
        <InspectorCloseButton onClose={onClose} />
      </div>
    </div>
  );
}
