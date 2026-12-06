import { useRef } from "react";
import { FilePlus, FolderPlus } from "lucide-react";
import { ContextMenuItem, ContextMenuSeparator } from "./context-menu.js";
import { DropdownMenuItem, DropdownMenuSeparator } from "./dropdown-menu.js";

export type ProjectFileCreationMenuProps = Readonly<{
  disabled: boolean;
  labels: Readonly<{ file: string; directory: string }>;
  onCreateFile: () => void;
  onCreateDirectory: () => void;
}>;

export function ProjectFileCreationMenuItems({
  disabled,
  labels,
  onCreateFile,
  onCreateDirectory,
  variant,
}: ProjectFileCreationMenuProps & Readonly<{ variant: "context" | "dropdown" }>) {
  const Item = variant === "context" ? ContextMenuItem : DropdownMenuItem;
  const Separator = variant === "context" ? ContextMenuSeparator : DropdownMenuSeparator;
  return (
    <>
      <Item disabled={disabled} onSelect={onCreateFile}>
        <FilePlus aria-hidden="true" className="size-4 text-muted-foreground" />
        <span>{labels.file}</span>
      </Item>
      <Item disabled={disabled} onSelect={onCreateDirectory}>
        <FolderPlus aria-hidden="true" className="size-4 text-muted-foreground" />
        <span>{labels.directory}</span>
      </Item>
      <Separator />
    </>
  );
}

// 菜单卸载后再打开 Dialog，确保 WebKit 在菜单释放焦点后聚焦名称输入框。
export function useProjectFileCreationMenuFocus() {
  const pendingCreation = useRef<(() => void) | null>(null);
  return {
    prepareCreation: (action: () => void) => () => {
      pendingCreation.current = action;
    },
    onCloseAutoFocus: (event: Event) => {
      const action = pendingCreation.current;
      if (action === null) return;
      event.preventDefault();
      pendingCreation.current = null;
      action();
    },
  };
}
