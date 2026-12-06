import { writeDeferredClipboardText } from "@codexly/frontend-core/clipboard";
import { toast } from "./notifications.js";

export function copyTaskSessionId(
  binding: Promise<{ sessionId: string | null }>,
  labels: Readonly<{ unavailable: string; failed: string }>,
  write = writeDeferredClipboardText,
): void {
  const noSession = new Error(labels.unavailable);
  const text = binding.then(({ sessionId }) => {
    if (sessionId === null) throw noSession;
    return sessionId;
  });
  void write(text).catch((error: unknown) => {
    if (error === noSession) toast.info(labels.unavailable);
    else toast.error(labels.failed);
  });
}
