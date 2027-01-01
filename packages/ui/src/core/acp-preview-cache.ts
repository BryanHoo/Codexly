import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { hashKey, QueryClientContext, type QueryClient } from "@tanstack/react-query";
import {
  hasAcpAgentConnection,
  isAcpModelScopedOption,
  type AcpConfigOption,
  type AcpConfigPreview,
  type AcpConfigValues,
  type AcpSettingsSnapshot,
  type AgentEngine,
} from "@codexly/protocol";

type Load = (engine: AgentEngine, signal: AbortSignal) => Promise<AcpConfigPreview | null>;
type Catalog = Readonly<Partial<Record<AgentEngine, AcpConfigPreview>>>;
const queryKey = ["acp-preview"] as const;
const queryHash = hashKey(queryKey);
const empty: Catalog = {};
export const AcpStartupCacheContext = createContext(false);
export const acpSettingsSnapshotKey = (engine: AgentEngine) =>
  ["acp-settings-snapshot", engine] as const;
export const acpSettingsRefreshKey = (engine: AgentEngine) =>
  ["acp-settings-refresh", engine] as const;
const queues = new WeakMap<
  QueryClient,
  {
    attempts: Map<AgentEngine, AbortController>;
    tail: Promise<void> | undefined;
    load: Load;
  }
>();
const retries = new WeakMap<AbortController, Promise<void>>();

export function readCachedAcpPreview(cache: QueryClient | undefined, engine: AgentEngine) {
  return cache?.getQueryData<Catalog>(queryKey)?.[engine];
}

export function useAcpPreviewCatalog(): Catalog {
  const cache = useContext(QueryClientContext);
  const subscribe = useCallback(
    (notify: () => void) =>
      cache?.getQueryCache().subscribe(({ query }) => {
        if (query.queryHash === queryHash) notify();
      }) ?? (() => undefined),
    [cache],
  );
  const read = useCallback(() => cache?.getQueryData<Catalog>(queryKey) ?? empty, [cache]);
  return useSyncExternalStore(subscribe, read, read);
}

export function overlayAcpConfig(
  options: readonly AcpConfigOption[],
  values: AcpConfigValues,
): AcpConfigOption[] {
  return options.map((option) => {
    const value = values[option.id];
    if (option.type === "select" && typeof value === "string")
      return { ...option, currentValue: value };
    if (option.type === "boolean" && typeof value === "boolean")
      return { ...option, currentValue: value };
    return option;
  });
}

export type AcpModelChange = Readonly<{ configId: string; value: string }>;

export function isAcpModelOption(
  option: AcpConfigOption,
): option is Extract<AcpConfigOption, { type: "select" }> {
  return option.type === "select" && (option.category === "model" || option.id === "model");
}

export function modelScopedAcpOptions(
  baseline: readonly AcpConfigOption[],
  cached: AcpConfigPreview | undefined,
  values: AcpConfigValues,
): { options: readonly AcpConfigOption[]; missingModel?: AcpModelChange } {
  const model = baseline.find(isAcpModelOption);
  const picked = model && values[model.id];
  if (!model || typeof picked !== "string" || !picked || picked === model.currentValue)
    return { options: baseline };
  const next = cached?.modelOptions?.find((entry) => entry.modelId === picked)?.configOptions;
  // 空数组表示已确认该模型没有专属选项，只有缺失快照才需要预览。
  return {
    options: [...baseline.filter((option) => !isAcpModelScopedOption(option)), ...(next ?? [])],
    ...(next ? {} : { missingModel: { configId: model.id, value: picked } }),
  };
}

/** 模型变化时清理上一模型的显式设置，保留独立的权限和模式。 */
export function resetAcpModelOverrides(
  options: readonly AcpConfigOption[],
  cached: AcpConfigPreview | undefined,
  values: AcpConfigValues,
  configId: string,
  value: string | boolean,
): AcpConfigValues {
  const model = options.find(isAcpModelOption);
  if (model?.id !== configId || (values[configId] ?? model.currentValue) === value) return values;
  const scoped = new Set([
    ...options.filter(isAcpModelScopedOption).map(({ id }) => id),
    ...(cached?.modelOptions ?? []).flatMap(({ configOptions }) =>
      configOptions.map(({ id }) => id),
    ),
  ]);
  return Object.fromEntries(Object.entries(values).filter(([id]) => !scoped.has(id)));
}

/** 用实时会话或模型预览补齐选项，保留启动快照中的默认模式和选项值。 */
export function rememberAcpModelOptions(
  cache: QueryClient,
  engine: AgentEngine,
  options: AcpConfigOption[],
): void {
  const current = readCachedAcpPreview(cache, engine);
  const model = options.find(isAcpModelOption);
  if (!model?.currentValue) return;
  const previous = current?.modelOptions ?? [];
  const configOptions = options.filter(isAcpModelScopedOption);
  const old = previous.find((entry) => entry.modelId === model.currentValue);
  if (old && JSON.stringify(old.configOptions) === JSON.stringify(configOptions)) return;
  const modelOptions = [
    ...previous.filter((entry) => entry.modelId !== model.currentValue),
    {
      modelId: model.currentValue,
      configOptions,
    },
  ].slice(-128);
  cache.setQueryData<Catalog>(queryKey, (catalog) => ({
    ...catalog,
    [engine]: {
      ...current,
      // 首次发送抢占探测时也能立即展示该 Agent 的模型目录。任务选中的模型不充当默认值。
      configOptions: current?.configOptions.length
        ? current.configOptions
        : [{ ...model, currentValue: "" }],
      values: current?.values ?? {},
      modelOptions,
    },
  }));
}

export function warmAcpPreviews(
  cache: QueryClient,
  engines: readonly AgentEngine[],
  load: Load,
  timeoutMs?: number,
  readCached?: Load,
): Promise<void> {
  let queue = queues.get(cache);
  if (!queue) {
    queue = { attempts: new Map(), tail: undefined, load };
    queues.set(cache, queue);
    cache.setQueryDefaults(queryKey, { gcTime: Infinity });
  }
  const current = queue;
  current.load = load;
  // 目录同步时同时撤销在途请求和排队项，最后一个 Agent 关闭时也要处理空列表。
  for (const engine of current.attempts.keys()) {
    if (engines.includes(engine)) continue;
    clearAcpAgentCache(cache, engine);
  }
  for (const engine of engines) {
    if (current.attempts.has(engine)) continue;
    const attempt = new AbortController();
    current.attempts.set(engine, attempt);
    // 启动和切换开关只并行读宿主快照，保留 load 给用户打开模型菜单或主动刷新的操作。
    const published = readCachedAcpPreview(cache, engine)?.modelOptions;
    const publish = (preview: AcpConfigPreview) => {
      cache.setQueryData<Catalog>(queryKey, (previous) => {
        const learned = new Map<string, NonNullable<AcpConfigPreview["modelOptions"]>[number]>();
        for (const entry of previous?.[engine]?.modelOptions ?? []) {
          if (!published?.includes(entry)) learned.set(entry.modelId, entry);
        }
        if (!learned.size) return { ...previous, [engine]: preview };
        // 探测等待期间由真实会话公布的选项优先，避免旧快照覆盖刚切换的模型。
        const choices = new Map(preview.modelOptions?.map((entry) => [entry.modelId, entry]));
        for (const [id, entry] of learned) {
          choices.delete(id);
          choices.set(id, entry);
        }
        return {
          ...previous,
          [engine]: { ...preview, modelOptions: [...choices.values()].slice(-128) },
        };
      });
    };
    if (readCached) {
      // 首次配置时工作区还没有该助手。直接沿用刚确认的默认模型，避免等用户打开菜单才显示。
      const snapshot = cache.getQueryData<AcpSettingsSnapshot>(acpSettingsSnapshotKey(engine));
      const options = snapshot?.defaults?.configOptions;
      if (
        options?.length &&
        hasAcpAgentConnection(snapshot?.profile) &&
        !readCachedAcpPreview(cache, engine)?.configOptions.length
      )
        publish(previewFromOptions(options));
      void readCached(
        engine,
        AbortSignal.any([attempt.signal, AbortSignal.timeout(timeoutMs ?? 8_000)]),
      )
        .then((preview) => {
          if (preview && current.attempts.get(engine) === attempt) publish(preview);
        })
        .catch(() => undefined);
      continue;
    }
    const job = async () => {
      if (current.attempts.get(engine) !== attempt) return;
      // CodeFree O 的宿主冷启动探测最多 20 秒，额外留出传输与回收时间。
      const budget = timeoutMs ?? (engine === "acp-codefree-o" ? 22_000 : 8_000);
      const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(budget)]);
      // 即使传输没有响应取消，也要让队列按时前进。超时或设置更新后的结果不能写回。
      const timeout = new Promise<undefined>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolve(undefined);
          },
          { once: true },
        );
      });
      try {
        const result = await Promise.race([current.load(engine, signal), timeout]);
        if (result && !signal.aborted && current.attempts.get(engine) === attempt) {
          publish(result);
        }
      } catch {
        // 登录失效等错误由实际发送报告，启动读取失败只影响该 Agent 的菜单。
      }
    };
    current.tail = current.tail ? current.tail.then(job) : job();
  }
  return current.tail ?? Promise.resolve();
}

export function needsAcpModelCatalog(engine: AgentEngine, options?: readonly AcpConfigOption[]) {
  if (!options?.length) return true;
  // Codex 恢复期间可能只公布权限和模式，其他 Agent 则可能本来就不提供模型选择。
  return engine === "codex" && !options.find(isAcpModelOption)?.options.length;
}

type PreviewTarget = "draft" | "model";

function missingPreview(cache: QueryClient, engine: AgentEngine, target: PreviewTarget) {
  const options = readCachedAcpPreview(cache, engine)?.configOptions;
  // 草稿已有可用配置时不重复启动探测，历史任务和模型菜单才需要补齐模型目录。
  if (!options?.length || (target === "model" && needsAcpModelCatalog(engine, options)))
    return true;
  // 真实任务补入的模型目录没有默认值，仍需向宿主获取独立的默认模型、思考和权限。
  const [only] = options;
  return options.length === 1 && only && isAcpModelOption(only) && only.currentValue === "";
}

/** 每次进入草稿或任务都重新检查，当前页面持续失败时不轮询。 */
export function useMissingAcpPreviewRetry(
  engine: AgentEngine,
  scope: object,
  enabled: boolean,
  target: PreviewTarget = "model",
) {
  const cache = useContext(QueryClientContext);
  const cacheOnly = useContext(AcpStartupCacheContext);
  useEffect(() => {
    // 空快照不是失败，打开空白草稿不能在一秒后绕过连接引导。
    if (cacheOnly || !enabled || !cache || !missingPreview(cache, engine, target)) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void retryMissingAcpPreview(cache, engine, controller.signal, target);
    }, 1_000);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [cache, engine, scope, enabled, target, cacheOnly]);
}

/** 浏览其他 Agent 时草稿引擎不变，空菜单也需要主动等待一次探测。 */
export function useAcpMenuRefresh(engine: AgentEngine, enabled: boolean) {
  const cache = useContext(QueryClientContext);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!enabled || !cache) return;
    const controller = new AbortController();
    setPending(true);
    void retryMissingAcpPreview(cache, engine, controller.signal).finally(() => {
      if (!controller.signal.aborted) setPending(false);
    });
    return () => {
      controller.abort();
    };
  }, [cache, engine, enabled]);
  return enabled && pending;
}

/** 等待启动探测结束，分屏共享同一轮补读。 */
export async function retryMissingAcpPreview(
  cache: QueryClient,
  engine: AgentEngine,
  signal: AbortSignal,
  target: PreviewTarget = "model",
) {
  const queue = queues.get(cache);
  const attempt = queue?.attempts.get(engine);
  if (!queue || !attempt) return;
  const pending = retries.get(attempt);
  if (pending) return pending;
  await queue.tail;
  // 设置检测会取消同一引擎的探测。等它释放身份锁再计时，避免补读也在排队时超时。
  const settings = cache.getQueryCache().find({ queryKey: acpSettingsRefreshKey(engine) });
  if (settings?.state.fetchStatus === "fetching") await settings.promise?.catch(() => undefined);
  if (signal.aborted || !missingPreview(cache, engine, target)) return;
  if (queue.attempts.get(engine) !== attempt) return queue.tail;
  void invalidateAcpPreviews(cache, engine);
  return queue.tail;
}

/** 切换 API 时保留正在读取的设置快照和模型菜单的刷新入口，只撤下旧连接的数据。 */
export function clearAcpConnectionCache(cache: QueryClient, engine: AgentEngine) {
  updateAcpPreviewOptions(cache, engine, []);
  // 侧栏和历史同步会持续观察身份。必须显式通知它们清空旧值，不能只移除查询。
  cache.setQueryData(["acp-agent-profile", engine], null);
  cache.removeQueries({ queryKey: ["acp-providers", engine], exact: true });
  cache.removeQueries({ queryKey: ["acp-defaults", engine], exact: true });
}

/** 目录变化和设置开关走同一清理路径，重开时重新读取与宿主当前配置匹配的快照。 */
export function clearAcpAgentCache(cache: QueryClient, engine: AgentEngine) {
  clearAcpConnectionCache(cache, engine);
  queues.get(cache)?.attempts.delete(engine);
  cache.removeQueries({ queryKey: acpSettingsRefreshKey(engine), exact: true });
  cache.removeQueries({ queryKey: acpSettingsSnapshotKey(engine), exact: true });
}

/** 保存设置或重新登录后只刷新受影响的 Agent。 */
export function invalidateAcpPreviews(cache: QueryClient, engine: AgentEngine): Promise<void> {
  const queue = queues.get(cache);
  if (queue?.attempts.has(engine)) {
    const engines = [...queue.attempts.keys()];
    queue.attempts.get(engine)?.abort();
    queue.attempts.delete(engine);
    const pending = warmAcpPreviews(cache, engines, queue.load);
    const attempt = queue.attempts.get(engine);
    // 只合并本轮正在进行的补读。完成后再次进入空菜单仍可重试。
    if (attempt) {
      retries.set(attempt, pending);
      void pending.finally(() => {
        retries.delete(attempt);
      });
    }
    return pending;
  }
  return Promise.resolve();
}

function previewFromOptions(configOptions: AcpConfigOption[]): AcpConfigPreview {
  return {
    configOptions,
    values: Object.fromEntries(configOptions.map(({ id, currentValue }) => [id, currentValue])),
  };
}

/** 全局默认值的保存回执包含完整选项，直接更新菜单，避免保存后再次启动临时会话。 */
export function updateAcpPreviewOptions(
  cache: QueryClient,
  engine: AgentEngine,
  configOptions: AcpConfigOption[],
) {
  if (!configOptions.length) cache.removeQueries({ queryKey: ["acp-draft-commands", engine] });
  const queue = queues.get(cache);
  if (!queue?.attempts.has(engine)) return;
  queue.attempts.get(engine)?.abort();
  queue.attempts.set(engine, new AbortController());
  if (!configOptions.length) {
    // 退出登录或换账号后不能继续展示旧账号的模型、专属选项和命令。
    cache.setQueryData<Catalog>(queryKey, (previous) => {
      if (!previous?.[engine]) return undefined;
      const { [engine]: _removed, ...next } = previous;
      return next;
    });
    return;
  }
  cache.setQueryData<Catalog>(queryKey, (previous) => ({
    ...previous,
    [engine]: {
      ...previous?.[engine],
      ...previewFromOptions(configOptions),
    },
  }));
}
