import { useEffect, useEffectEvent, useState, type ReactNode } from "react";

export type ReadLiveCommandOutput = (cursor: number, signal: AbortSignal) => Promise<unknown>;

type Page = Readonly<{ text: string; cursor: number; done: boolean; reset?: true }>;
const outputLimit = 256 * 1024;

function isPage(value: unknown, cursor: number): value is Page {
  return (
    !!value &&
    typeof value === "object" &&
    "text" in value &&
    typeof value.text === "string" &&
    "cursor" in value &&
    typeof value.cursor === "number" &&
    Number.isSafeInteger(value.cursor) &&
    value.text.length <= outputLimit &&
    ("reset" in value
      ? value.reset === true && value.cursor > cursor
      : value.cursor === cursor + value.text.length) &&
    "done" in value &&
    typeof value.done === "boolean"
  );
}

export function LiveCommandOutput({
  url,
  read,
  render,
  loading,
  error,
}: {
  url?: string | undefined;
  read?: ReadLiveCommandOutput | undefined;
  render: (text: string, streaming: boolean) => ReactNode;
  loading: string;
  error: string;
}) {
  const [state, setState] = useState<{ text: string; done: boolean }>();
  const [failed, setFailed] = useState(false);
  const readPage = useEffectEvent(async (cursor: number, signal: AbortSignal): Promise<unknown> => {
    if (read) return read(cursor, signal);
    if (!url) throw new Error("Missing command output transport");
    const endpoint = new URL(url, globalThis.location.href);
    endpoint.searchParams.set("cursor", String(cursor));
    const response = await fetch(endpoint, { signal, cache: "no-store" });
    if (!response.ok) throw new Error("Command output is unavailable");
    return response.json();
  });
  useEffect(() => {
    // 详情挂载才发起读取。同一详情串行续读，卸载中止在途请求和后续游标。
    const request = new AbortController();
    const consume = async () => {
      let cursor = 0;
      let text = "";
      while (!request.signal.aborted) {
        const page = await readPage(cursor, request.signal);
        if (!isPage(page, cursor)) throw new Error("Invalid command output page");
        request.signal.throwIfAborted();
        cursor = page.cursor;
        // 游标记录原文位置。宿主滚动窗口后替换首尾预览，避免重复拼接和持续持有旧正文。
        text = page.reset ? page.text : text + page.text;
        if (text.length > outputLimit) throw new Error("Invalid command output window");
        if (page.text || page.done) setState({ text, done: page.done });
        if (page.done) return;
      }
    };
    void consume().catch(() => {
      if (!request.signal.aborted) setFailed(true);
    });
    return () => {
      request.abort();
    };
  }, []);
  return (
    <>
      {state?.text ? render(state.text, !state.done && !failed) : null}
      {failed || !state ? (
        <p className="text-label text-muted-foreground" role="status">
          {failed ? error : loading}
        </p>
      ) : null}
    </>
  );
}
