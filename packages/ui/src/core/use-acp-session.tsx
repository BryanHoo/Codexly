import {
  isAcpModelOption,
  modelScopedAcpOptions,
  needsAcpModelCatalog,
  overlayAcpConfig,
  readCachedAcpPreview,
  rememberAcpModelOptions,
  resetAcpModelOverrides,
  useAcpPreviewCatalog,
  useMissingAcpPreviewRetry,
} from "./acp-preview-cache.js";
import { QueryClientContext } from "@tanstack/react-query";
import type { AcpProfileClient } from "./acp-fast-mode-gate.js";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  bindAcpSessionState,
  type AcpSessionSource,
  type AcpSessionView,
} from "@codexly/frontend-core/acp-session-binding";
import { isAcpModelScopedOption, type AcpConfigPreview } from "@codexly/protocol";
import type {
  AcpBackgroundTarget,
  AcpConfigOption,
  AcpConfigValues,
  AcpSessionState,
  AgentEngine,
} from "@codexly/protocol";

/** HTTP 与原生客户端均满足此端口；Hook 不导入任何平台传输。 */
export interface AcpSessionClient extends AcpProfileClient {
  cancelAcpBackground?: (
    projectId: string,
    taskId: string,
    target: AcpBackgroundTarget,
  ) => Promise<unknown>;
  getAcpSessionState: (
    projectId: string,
    taskId: string,
    options: { signal: AbortSignal },
  ) => Promise<AcpSessionState>;
  setAcpSessionConfig: (
    projectId: string,
    taskId: string,
    id: string,
    value: string | boolean,
    options: { signal: AbortSignal },
  ) => Promise<readonly AcpConfigOption[]>;
}
type SessionView = AcpSessionView & { lastModelOptions?: AcpConfigOption[] | undefined };
const pendingView: SessionView = {
  session: undefined,
  isPending: true,
  isSaving: false,
  error: null,
};

function sessionOptions(
  engine: AgentEngine,
  live: AcpConfigOption[] | undefined,
  cached: AcpConfigPreview | undefined,
  lastModelOptions: AcpConfigOption[] | undefined,
) {
  if (engine === "acp-codefree-o") return live ?? [];
  if (!live?.length && !lastModelOptions) return cached?.configOptions ?? [];
  live ??= [];
  const defaults = lastModelOptions ?? cached?.configOptions ?? [];
  if (!needsAcpModelCatalog(engine, live)) return live;
  const model = defaults.find(isAcpModelOption);
  if (!model?.options.length) return live;
  // 只补模型及关联选项，权限、模式等始终由当前任务决定。已有模型值时沿用该模型的档位。
  const current = live.find(isAcpModelOption);
  const scoped =
    current?.currentValue && current.currentValue !== model.currentValue
      ? cached?.modelOptions?.find((entry) => entry.modelId === current.currentValue)?.configOptions
      : defaults.filter(isAcpModelScopedOption);
  return [
    ...live.filter((option) => !isAcpModelOption(option)),
    current ? { ...current, options: model.options } : model,
    ...(scoped ?? []).filter((option) => !live.some(({ id }) => id === option.id)),
  ];
}

export function useAcpSession({
  client,
  engine,
  projectId,
  taskId,
  source,
  deferConfiguration = false,
}: Readonly<{
  client: AcpSessionClient;
  engine: AgentEngine;
  projectId: string;
  taskId: string;
  source?: AcpSessionSource;
  deferConfiguration?: boolean;
}>) {
  const queryCache = useContext(QueryClientContext);
  // CodeFree O 的模型和审批策略随原生会话保存。打开旧任务时先恢复，选择后立即写入。
  const defer = deferConfiguration && engine !== "acp-codefree-o";
  const scope = useMemo(
    () => ({
      binding: undefined as ReturnType<typeof bindAcpSessionState> | undefined,
    }),
    [client, engine, projectId, taskId, source, defer],
  );
  const [state, setState] = useState<{ scope: object; view: SessionView }>();
  const view = state?.scope === scope ? state.view : pendingView;
  useMissingAcpPreviewRetry(
    engine,
    scope,
    defer && needsAcpModelCatalog(engine, view.session?.configOptions),
  );
  useEffect(() => {
    // 在 effect 内创建绑定，StrictMode 的清理与重挂载不会复用已关闭的控制器。
    // 上次完整配置只在本次任务绑定内有效，切换任务时不能把它当成全局默认值。
    let lastModelOptions: AcpConfigOption[] | undefined;
    const publish = (view: AcpSessionView) => {
      const live = view.session?.configOptions;
      if (engine === "codex" && live && !needsAcpModelCatalog(engine, live))
        lastModelOptions = live;
      setState({ scope, view: { ...view, lastModelOptions } });
    };
    const binding = bindAcpSessionState({
      projectId,
      taskId,
      deferConfiguration: defer,
      prepareOverrides: (view, id, value) => {
        const cached = readCachedAcpPreview(queryCache, engine);
        const live = view.session?.configOptions;
        const options = sessionOptions(engine, live, cached, lastModelOptions);
        return resetAcpModelOverrides(
          modelScopedAcpOptions(options, cached, view.displayedOverrides ?? {}).options,
          cached,
          view.overrides ?? {},
          id,
          value,
        );
      },
      ...(source === undefined ? {} : { source }),
      read: (signal) => client.getAcpSessionState(projectId, taskId, { signal }),
      write: (id, value, signal) =>
        client.setAcpSessionConfig(projectId, taskId, id, value, { signal }),
      onChange: publish,
    });
    scope.binding = binding;
    publish(binding.getSnapshot());
    return () => {
      scope.binding = undefined;
      binding.dispose();
    };
  }, [client, engine, projectId, taskId, source, scope, defer, queryCache]);
  const setConfig = useCallback(
    (id: string, value: string | boolean) =>
      scope.binding?.setConfig(id, value) ?? Promise.resolve(false),
    [scope],
  );
  const runConfigured = useCallback(
    <T,>(execute: (overrides?: AcpConfigValues) => Promise<T>): Promise<T> => {
      if (!scope.binding) return Promise.reject(new Error("ACP 会话配置尚不可用于发送"));
      return scope.binding.runConfigured(execute);
    },
    [scope],
  );
  // 切换后的首帧即隔离旧任务，不能等待 effect 清理再隐藏旧值。
  return { ...view, setConfig, runConfigured };
}

/** CodeFree O 历史会话加载时只展示真实会话配置，避免将全局模型误显示为当前模型。 */
export function useAcpSessionConfigOptions(engine: AgentEngine, view: SessionView) {
  const catalog = useAcpPreviewCatalog();
  const cache = useContext(QueryClientContext);
  const cached = catalog[engine];
  const live = view.session?.configOptions;
  useEffect(() => {
    if (cache && live && !needsAcpModelCatalog(engine, live))
      rememberAcpModelOptions(cache, engine, live);
  }, [cache, engine, live]);
  return useMemo(() => {
    const options = sessionOptions(engine, live, cached, view.lastModelOptions);
    if (!view.overrides && !view.displayedOverrides) return { options };
    const values = { ...view.displayedOverrides, ...view.overrides };
    const scoped = modelScopedAcpOptions(options, cached, values);
    return { ...scoped, options: overlayAcpConfig(scoped.options, values) };
  }, [engine, live, cached, view.lastModelOptions, view.overrides, view.displayedOverrides]);
}
