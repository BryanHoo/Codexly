import type { AcpConfigPreview, AcpConfigPreviewRequest, AcpConfigValues } from "@codexly/protocol";

export type AcpDraftView = Readonly<{
  preview: AcpConfigPreview | undefined;
  isPending: boolean;
  isSaving: boolean;
  isSubmitting: boolean;
  canSubmit: boolean;
  error: Error | null;
}>;
/** 两端共用草稿协商与提交互斥；传输由交付层注入。 */
export function bindAcpDraft(
  input: Readonly<{
    initialValues?: AcpConfigValues;
    allowDefaultSubmit?: boolean;
    preview: (request: AcpConfigPreviewRequest, signal: AbortSignal) => Promise<AcpConfigPreview>;
    onChange: (view: AcpDraftView) => void;
  }>,
) {
  const abort = new AbortController();
  let closed = false;
  let values: AcpConfigValues = input.initialValues ?? {};
  let view: Omit<AcpDraftView, "canSubmit"> = {
    preview: undefined,
    isPending: true,
    isSaving: false,
    isSubmitting: false,
    error: null,
  };
  const canSubmit = () =>
    !closed &&
    !view.isSaving &&
    !view.error &&
    (view.isPending ? input.allowDefaultSubmit === true : view.preview !== undefined);
  const getSnapshot = (): AcpDraftView => ({
    ...view,
    canSubmit: canSubmit(),
  });
  const update = (patch: Partial<typeof view>) => {
    if (closed) return;
    view = { ...view, ...patch };
    input.onChange(getSnapshot());
  };
  // 重试要重新校验用户刚选的模型，成功前仍以最后一次确认的值为准。
  let failedChange: AcpConfigPreviewRequest["change"];
  const negotiate = async (change?: AcpConfigPreviewRequest["change"], initial = false) => {
    try {
      const result = await input.preview({ values, ...(change ? { change } : {}) }, abort.signal);
      if (closed) return false;
      failedChange = undefined;
      values = result.values;
      update({ preview: result, error: null });
      return true;
    } catch (error) {
      failedChange = change;
      update({ error: error instanceof Error ? error : new Error(String(error)) });
      return false;
    } finally {
      // 初始预览可能与首发并行，只有提交自身可以释放提交锁。
      update(initial ? { isPending: false } : { isSaving: false });
    }
  };
  void negotiate(undefined, true);
  return {
    getSnapshot,
    reload(): Promise<boolean> {
      if (closed || view.isPending || view.isSaving) return Promise.resolve(false);
      update({ isSaving: true });
      return negotiate(failedChange);
    },
    async setConfig(configId: string, value: string | boolean): Promise<boolean> {
      if (closed || view.isPending || view.isSaving || !view.preview) return false;
      update({ isSaving: true });
      return negotiate({ configId, value });
    },
    async submit<T>(execute: (overrides: AcpConfigValues) => Promise<T>): Promise<T> {
      if (!canSubmit()) throw new Error("ACP 草稿配置尚不可用于发送");
      // 一次发送只捕获当前配置。迟到的预览可以更新控件，但不能改变已发送请求。
      const configured = view.isPending ? {} : values;
      update({ isSaving: true, isSubmitting: true });
      try {
        return await execute(configured);
      } finally {
        update({ isSaving: false, isSubmitting: false });
      }
    },
    dispose() {
      closed = true;
      abort.abort();
    },
  };
}
