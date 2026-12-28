import type { AcpProfileClient } from "./acp-fast-mode-gate.js";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import {
  modelScopedAcpOptions,
  overlayAcpConfig,
  readCachedAcpPreview,
  resetAcpModelOverrides,
  useMissingAcpPreviewRetry,
  useAcpPreviewCatalog,
} from "./acp-preview-cache.js";
import { bindAcpDraft, type AcpDraftView } from "@codexly/frontend-core/acp-draft-binding";
import type {
  AcpConfigPreview,
  AcpConfigPreviewRequest,
  AcpConfigValues,
  AgentEngine,
} from "@codexly/protocol";

export interface AcpDraftClient extends AcpProfileClient {
  previewAcpConfig(
    projectId: string,
    engine: AgentEngine,
    input: AcpConfigPreviewRequest,
    options: { signal: AbortSignal },
  ): Promise<AcpConfigPreview>;
}

const pendingView: AcpDraftView = {
  preview: undefined,
  isPending: true,
  isSaving: false,
  isSubmitting: false,
  canSubmit: false,
  error: null,
};
export function useAcpDraft({
  projectId,
  engine,
  workspace,
  draftId,
  enabled = true,
  allowDefaultSubmit = false,
  planConfig,
}: Readonly<{
  projectId: string;
  engine: AgentEngine;
  workspace: string;
  draftId?: string;
  enabled?: boolean;
  allowDefaultSubmit?: boolean;
  planConfig?: Readonly<{ engine?: AgentEngine; values: AcpConfigValues }> | undefined;
}>) {
  const catalog = useAcpPreviewCatalog();
  const queryCache = useContext(QueryClientContext);
  const cached = catalog[engine];
  const scope = useMemo(
    () => ({ binding: undefined as ReturnType<typeof bindAcpDraft> | undefined }),
    [projectId, draftId, engine, workspace, enabled, allowDefaultSubmit, planConfig],
  );
  useMissingAcpPreviewRetry(engine, scope, enabled, "draft");
  const [state, setState] = useState<{ scope: object; view: AcpDraftView }>();
  useEffect(() => {
    if (!enabled) return;
    // 旧版提交记录属于此前的发送，草稿只读取本次配置。
    const binding = bindAcpDraft({
      ...(planConfig?.engine === engine ? { initialValues: planConfig.values } : {}),
      allowDefaultSubmit,
      preview: ({ values, change }) => {
        const known = readCachedAcpPreview(queryCache, engine);
        return Promise.resolve({
          configOptions: [],
          // 快照只负责展示。真正提交时仅发送用户主动修改的值。
          values: change
            ? {
                ...resetAcpModelOverrides(
                  known?.configOptions ?? [],
                  known,
                  values,
                  change.configId,
                  change.value,
                ),
                [change.configId]: change.value,
              }
            : values,
        });
      },
      onChange: (view) => {
        setState({ scope, view });
      },
    });
    scope.binding = binding;
    setState({ scope, view: binding.getSnapshot() });
    return () => {
      scope.binding = undefined;
      binding.dispose();
    };
  }, [scope, engine, enabled, allowDefaultSubmit, queryCache, planConfig]);
  const setConfig = useCallback(
    (id: string, value: string | boolean) =>
      scope.binding?.setConfig(id, value) ?? Promise.resolve(false),
    [scope],
  );
  const submit = useCallback(
    <T,>(execute: (overrides: AcpConfigValues) => Promise<T>): Promise<T> => {
      if (!scope.binding) return Promise.reject(new Error("ACP 草稿配置尚不可用于发送"));
      return scope.binding.submit(execute);
    },
    [scope],
  );
  const isSubmittingNow = useCallback(
    () => scope.binding?.getSnapshot().isSubmitting === true,
    [scope],
  );
  const reload = useCallback(() => scope.binding?.reload() ?? Promise.resolve(false), [scope]);
  const current = state?.scope === scope ? state.view : pendingView;
  const values = current.preview?.values;
  const preview = useMemo(() => {
    const scoped = modelScopedAcpOptions(cached?.configOptions ?? [], cached, values ?? {});
    return {
      ...cached,
      values: values ?? {},
      configOptions: overlayAcpConfig(scoped.options, values ?? {}),
      missingModel: scoped.missingModel,
    };
  }, [cached, values]);
  return {
    ...current,
    catalog,
    preview,
    setConfig,
    submit,
    isSubmittingNow,
    reload,
  };
}
