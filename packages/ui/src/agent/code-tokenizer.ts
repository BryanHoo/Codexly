import { CodeTokenCache } from "./code-token-cache.js";
import type { HighlightLanguage } from "./code-languages.js";
import type { TokenizedCode } from "./code-tokens.js";

let tokenCache: CodeTokenCache | undefined;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;

function releaseAfterIdle() {
  // 只在命中或写入后延后一次回收。页面仍持有自己的高亮结果，回收不会触发重绘。
  clearTimeout(releaseTimer);
  releaseTimer = setTimeout(() => {
    tokenCache = undefined;
    releaseTimer = undefined;
  }, 60_000);
}

interface HighlightJob {
  controller: AbortController;
  result: Promise<TokenizedCode>;
  viewers: number;
}
const pending = new Map<string, HighlightJob>();

async function highlight(code: string, language: HighlightLanguage, signal: AbortSignal) {
  const { highlightCode } = await import("./code-highlighter.js");
  const tokenized = await highlightCode(code, language, signal);
  signal.throwIfAborted();
  tokenCache ??= new CodeTokenCache();
  if (tokenCache.set(language, code, tokenized)) releaseAfterIdle();
  return tokenized;
}

export async function tokenizeCode(
  code: string,
  language: HighlightLanguage,
  signal?: AbortSignal,
): Promise<TokenizedCode> {
  signal?.throwIfAborted();
  const cached = tokenCache?.get(language, code);
  if (cached !== undefined) {
    releaseAfterIdle();
    return cached;
  }

  // 仅在计算期间按完整源码共享任务，最后一个查看器离开才取消，重新打开可立即重试。
  const key = language + ":" + code;
  let job = pending.get(key);
  if (!job) {
    const controller = new AbortController();
    const result = highlight(code, language, controller.signal).finally(() => {
      if (!controller.signal.aborted) pending.delete(key);
    });
    job = { controller, result, viewers: 0 };
    pending.set(key, job);
  }
  const active = job;
  active.viewers++;
  const leave = () => {
    if (--active.viewers === 0) {
      if (pending.get(key) === active) pending.delete(key);
      active.controller.abort();
    }
  };
  signal?.addEventListener("abort", leave, { once: true });
  try {
    const result = await active.result;
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener("abort", leave);
  }
}
