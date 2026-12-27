import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "./button.js";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "./dialog.js";

interface Page {
  diff: string;
  staged?: boolean;
  nextCursor?: string | null | undefined;
}
export type ReadGitPage = (cursor: string, signal: AbortSignal) => Promise<Page>;

export function GitDiffPages({
  read,
  path,
  language,
}: {
  read: ReadGitPage;
  path: string;
  language: string;
}) {
  const zh = language.startsWith("zh");
  const id = useId();
  const [open, setOpen] = useState(false);
  const [cursors, setCursors] = useState(["0"]);
  const cursor = cursors.at(-1) ?? "0";
  // 原始补丁可能在一个 hunk 中间分页，按纯文本显示，避免高亮器把半段补丁误识别为完整差异。
  const page = useQuery({
    queryKey: ["git-raw-page", id, path, open ? cursor : null],
    enabled: open,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: ({ signal }) => read(cursor, signal),
  });
  const next = page.data?.nextCursor;
  const staged = page.data?.staged;
  const side = staged ? (zh ? "已暂存" : "Staged") : zh ? "未暂存" : "Unstaged";
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (!value) setCursors(["0"]);
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="link" className="sticky left-0">
          {zh ? "分页查看完整差异" : "View full diff by page"}
        </Button>
      </DialogTrigger>
      <DialogContent
        closeLabel={zh ? "关闭" : "Close"}
        className="grid h-[82dvh] max-w-[72rem] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto]"
      >
        <DialogTitle className="truncate pr-10">
          {staged === undefined ? null : side + " · "}
          {path}
        </DialogTitle>
        {page.isError ? (
          <div role="alert">
            {zh
              ? "文件已变化或读取失败，请重新打开差异。"
              : "The file changed or could not be read. Reopen the diff."}
          </div>
        ) : page.isPending ? (
          <div role="status">{zh ? "正在读取差异…" : "Loading diff…"}</div>
        ) : (
          <pre key={cursor} className="overflow-auto text-body-small">
            {page.data.diff}
          </pre>
        )}
        <div className="flex items-center justify-center gap-3">
          <Button
            disabled={cursors.length === 1}
            onClick={() => {
              setCursors(cursors.slice(0, -1));
            }}
          >
            {zh ? "上一页" : "Previous page"}
          </Button>
          <span aria-live="polite">{cursors.length}</span>
          <Button
            disabled={!next}
            onClick={() => {
              if (next) setCursors([...cursors, next]);
            }}
          >
            {zh ? "下一页" : "Next page"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
