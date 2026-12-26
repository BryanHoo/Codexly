import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { File } from "lucide-react";

import {
  PromptInputCommand,
  PromptInputCommandEmpty,
  PromptInputCommandGroup,
  PromptInputCommandItem,
  PromptInputCommandList,
} from "../agent/prompt-input-controls.js";

function parentPath(path: string, name: string): string {
  const parent = path.slice(0, Math.max(0, path.length - name.length)).replace(/\/$/u, "");
  return parent === "" ? "." : parent;
}

export function ComposerFileMenu<FileEntry extends { name: string; path: string }>({
  props,
  t,
}: Readonly<{
  props: {
    activeCommandIndex: number;
    commandMenuId: string;
    fileMenuOpen: boolean;
    fileSearchError: Error | null;
    fileSearchPending: boolean;
    filePageActions: readonly { key: "previousPage" | "nextPage"; run: () => void }[];
    fileSearchResults: readonly FileEntry[];
    onSelectFileReference: (file: FileEntry) => void;
    turnControlsDisabled: boolean;
  };
  t: (key: string) => string;
}>) {
  if (!props.fileMenuOpen || props.turnControlsDisabled) {
    return null;
  }
  return (
    <PromptInputCommand
      aria-label={t("composer.fileSearch")}
      className="absolute inset-x-0 bottom-full z-20 mb-2"
      id={props.commandMenuId}
    >
      <PromptInputCommandList>
        {props.fileSearchPending ? (
          <PromptInputCommandEmpty>{t("composer.fileSearchLoading")}</PromptInputCommandEmpty>
        ) : props.fileSearchError !== null ? (
          <PromptInputCommandEmpty>{t("composer.fileSearchFailed")}</PromptInputCommandEmpty>
        ) : props.fileSearchResults.length === 0 ? (
          <PromptInputCommandEmpty>{t("composer.fileSearchEmpty")}</PromptInputCommandEmpty>
        ) : (
          <PromptInputCommandGroup label={t("composer.fileSearchGroup")}>
            {props.fileSearchResults.map((file, index) => (
              <PromptInputCommandItem
                active={index === props.activeCommandIndex}
                id={`${props.commandMenuId}-item-${String(index)}`}
                key={file.path}
                onClick={() => {
                  props.onSelectFileReference(file);
                }}
              >
                <File aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <span className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span className="shrink-0 font-medium text-foreground">{file.name}</span>
                  <span className="min-w-0 truncate text-caption text-muted-foreground">
                    {formatDisplayPath(parentPath(file.path, file.name))}
                  </span>
                </span>
              </PromptInputCommandItem>
            ))}
          </PromptInputCommandGroup>
        )}
        {props.filePageActions.map(({ key, run }, offset) => (
          <PromptInputCommandItem
            key={key}
            id={props.commandMenuId + "-item-" + String(props.fileSearchResults.length + offset)}
            active={props.activeCommandIndex === props.fileSearchResults.length + offset}
            onClick={run}
          >
            {t("composer." + key)}
          </PromptInputCommandItem>
        ))}
      </PromptInputCommandList>
    </PromptInputCommand>
  );
}
