/** 放弃等待时释放任务串行锁。迟到的 RPC 结果由调用者按会话身份清理。 */
export async function abortStartup<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  const aborted = Promise.withResolvers<never>();
  const cancel = () => {
    aborted.reject(signal.reason instanceof Error ? signal.reason : new Error("ACP 请求已取消"));
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await Promise.race([operation, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
