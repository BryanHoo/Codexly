import { codexRevision } from "./native-connection.js";
import { createHash } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { AcpAgentServices, AgentTaskScope, LocalCatalogStore } from "@codexly/core";
import type {
  AcpConfigOption,
  AcpConfigValues,
  AcpSettingsSnapshot,
  AgentEngine,
} from "@codexly/protocol";
import type { AcpAgentCatalog } from "./agent-catalog.js";
import type { AcpAgentHandle, AcpAgentLauncher, AcpRuntimeDiagnostic } from "./agent-launcher.js";
import type { AcpClientCallbacks, AcpConnection } from "./connection.js";
import type { AcpSettingsStore, AcpStoredSettings } from "./settings-store.js";
import type { AcpStorageLeases } from "./storage-lease.js";
import { findAgentExecutable } from "./agent-executable.js";
import { AcpProviderRouting } from "./provider-routing.js";
import { AcpStartupConfig } from "./startup-config.js";
import { prepareAcpDefaults } from "./configuration.js";
import { previewAcpConfig, waitForAcpPreview } from "./config-preview.js";
import { CODEFREE_ENGINE, codefreeCredentialRevision } from "./codefree-authorization.js";
import { AcpSettingsSnapshots } from "./settings-snapshot.js";
import { AcpAgentProvider } from "./provider.js";
import type { AcpHistory } from "./history.js";
import type { AcpSessionInitialization } from "./session-initialization.js";
import {
  hasAcpModel,
  isAcpModelOption,
  nativeAcpModelRefresh,
  refreshAcpOptions,
} from "./model-refresh.js";

/** 启动快照共用宿主设置身份，独立探测进程仅在私有工作区运行。 */
import type { AcpCommandOutputHub } from "./command-output.js";

interface StartupRuntime {
  directory: string;
  catalog: AcpAgentCatalog;
  settings: AcpSettingsStore;
  launch: AcpAgentLauncher;
  store: LocalCatalogStore;
}

export function createAcpStartupConfig(
  { directory, catalog, settings: settingsStore, launch, store }: StartupRuntime,
  leases: AcpStorageLeases,
  readSettings: (engine: AgentEngine, signal: AbortSignal) => Promise<AcpSettingsSnapshot>,
) {
  const cache = new AcpStartupConfig(
    join(directory, "config-cache"),
    async (engine) => {
      const command = await catalog.command(engine);
      const env = { ...(await catalog.launchEnvironment()), ...command.env };
      const executable = isAbsolute(command.command)
        ? command.command
        : await findAgentExecutable(command.command, env);
      const native =
        engine === "codex"
          ? env["CODEX_PATH"]
          : engine === "claude"
            ? env["CLAUDE_CODE_EXECUTABLE"]
            : undefined;
      const paths = new Set(
        [executable, command.args[0], native].filter(
          (path): path is string => path !== undefined && isAbsolute(path),
        ),
      );
      const [files, revision, settings] = await Promise.all([
        Promise.all(
          [...paths].map(async (path) => {
            const info = await stat(path).catch(() => undefined);
            return [path, info?.ino, info?.mtimeMs, info?.size];
          }),
        ),
        engine === "codex"
          ? codexRevision(env, directory)
          : engine === CODEFREE_ENGINE
            ? codefreeCredentialRevision(env)
            : undefined,
        settingsStore.inspect(engine),
      ]);
      // 只写入身份摘要，命令环境和设置里的认证信息留在宿主。
      return createHash("sha256")
        .update(JSON.stringify([command, files, revision, settings]))
        .digest("hex");
    },
    leases,
  );
  async function probe(engine: AgentEngine, signal: AbortSignal) {
    const cwd = join(directory, "config-cache", "workspace");
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    const handle = await launch(
      engine,
      {
        id: "acp-config-cache",
        kind: "temporary",
        rootPath: cwd,
        runtimeWorkspaceRoots: [cwd],
      },
      {},
      { signal, handshakeTimeoutMs: 8_000 },
    );
    try {
      signal.throwIfAborted();
      const connection = handle.connection;
      const restored = async () => {
        await new AcpProviderRouting(engine, settingsStore).restore(connection);
        const saved = await settingsStore.inspect(engine);
        signal.throwIfAborted();
        return previewAcpConfig(connection, cwd, saved, {}, undefined, {
          includeCommands: true,
          registerSession: async (sessionId) => {
            await store.catalog("acp.session.background", { engine, sessionId });
          },
          releaseSession: async (sessionId) => {
            if (connection.canCloseSessions && !signal.aborted)
              await connection.closeSession(sessionId);
          },
        });
      };
      return await waitForAcpPreview(restored(), signal);
    } finally {
      // 独立探测进程的取消只释放自身，真实会话可以立即启动。
      await handle.close().catch(() => undefined);
    }
  }
  return {
    cache,
    settings: new AcpSettingsSnapshots(
      join(directory, "settings-cache"),
      cache.binding,
      readSettings,
      leases,
    ),
    read: (engine: AgentEngine) => cache.read(engine),
    refresh: (engine: AgentEngine, signal?: AbortSignal) =>
      cache.refresh(engine, (active) => probe(engine, active), signal),
  };
}

/** 草稿仍沿用已有的降级策略。设置页需要收到刷新错误，才能提示当前展示的是上次结果。 */
export function dispatchSettingsCache(
  startup: NonNullable<AcpAgentServices["startupConfig"]>,
  method:
    | "settings.cache.read"
    | "settings.cache.refresh"
    | "settings.snapshot.read"
    | "settings.snapshot.refresh",
  engine: AgentEngine,
  signal: AbortSignal,
) {
  switch (method) {
    case "settings.snapshot.read":
      return startup.settings?.read(engine) ?? null;
    case "settings.snapshot.refresh":
      return startup.settings?.refresh(engine, signal) ?? null;
    case "settings.cache.read":
      return startup.read(engine);
    case "settings.cache.refresh":
      return startup.refresh(engine, signal).catch(() => startup.read(engine));
  }
}

const bindings = new WeakMap<AcpConnection, Promise<string | undefined>>();

export function initializeStartupAwareSession(
  cache: AcpStartupConfig,
  settings: AcpSettingsStore,
  engine: AgentEngine,
) {
  return async (
    connection: AcpConnection,
    sessionId: string,
    options: AcpConfigOption[],
    frozen?: AcpStoredSettings,
    modelOverrides?: AcpConfigValues,
    signal?: AbortSignal,
  ) => {
    let applied = frozen ?? (await settings.read(engine));
    const modelId = options.find(isAcpModelOption)?.id ?? "model";
    const previousModel = frozen?.values[modelId];
    const requested = modelOverrides?.[modelId];
    if (frozen?.configured && typeof previousModel === "string" && requested === undefined) {
      const saved = await settings.inspect(engine);
      const model = saved.values[modelId];
      if (saved.configured && typeof model === "string" && model !== previousModel) {
        if (nativeAcpModelRefresh.has(connection))
          options = await refreshAcpOptions(connection, sessionId, modelId, model, options, signal);
        // 首发失败留下的冻结配置只替换已下架的模型，其余设置继续沿用同一任务的记录。
        if (!hasAcpModel(options, modelId, previousModel) && hasAcpModel(options, modelId, model))
          applied = { ...frozen, values: { ...frozen.values, [modelId]: model } };
      }
    }
    const { configOptions } = await prepareAcpDefaults(
      connection,
      sessionId,
      options,
      applied,
      undefined,
      false,
      modelOverrides,
      signal,
    );
    void bindings
      .get(connection)
      ?.then(async (binding) => {
        if (binding === undefined) return;
        // 恢复旧任务时冻结过的设置可能已被修改，旧值不能进入全局菜单。
        if (
          requested === undefined &&
          JSON.stringify(applied) === JSON.stringify(await settings.inspect(engine))
        )
          await cache.rememberDefaults(engine, binding, configOptions);
      })
      .catch(() => undefined);
    return configOptions;
  };
}

/** 仅在会话公布不同配置时学习，磁盘操作独立于协议流和发送回执。 */
function observeAcpConnection(
  cache: AcpStartupConfig,
  engine: AgentEngine,
  callbacks: AcpClientCallbacks,
  binding: Promise<string | undefined>,
): AcpClientCallbacks {
  let lastOptions = "";
  return {
    ...callbacks,
    onSessionState: (sessionId, state) => {
      const emitted = callbacks.onSessionState?.(sessionId, state);
      if (state.configOptions.length > 0) {
        const signature = JSON.stringify(state.configOptions);
        if (signature !== lastOptions) {
          lastOptions = signature;
          void binding.then((current) =>
            current === undefined ? undefined : cache.observe(engine, current, state.configOptions),
          );
        }
      }
      return emitted;
    },
  };
}

/** 管理项目连接的关闭回执，并在旁路学习真实 Agent 公布的配置。 */
function startupAwareAcpConnector(
  runtime: Pick<StartupRuntime, "launch" | "settings">,
  scope: AgentTaskScope,
  engine: AgentEngine,
  cache: AcpStartupConfig,
  handles: Set<AcpAgentHandle>,
  previousProvider: string | undefined,
) {
  let reaping: Promise<void> | undefined;
  return async (callbacks: AcpClientCallbacks) => {
    // 协议流关闭不代表子进程已退出。重连前先回收旧进程，避免两个 Agent 同时占用原会话。
    await reaping;
    // 原生供应商的模型目录与网关不同，不能写入同一个启动配置缓存。
    const binding = previousProvider ? undefined : cache.binding(engine).catch(() => undefined);
    const handle = await new AcpProviderRouting(engine, runtime.settings).launchTask(
      (options) =>
        runtime.launch(
          engine,
          scope,
          binding ? observeAcpConnection(cache, engine, callbacks, binding) : callbacks,
          options,
        ),
      previousProvider,
    );
    if (binding) bindings.set(handle.connection, binding);
    handles.add(handle);
    const reaped = handle.connection.closed.then(() => handle.close());
    reaping = reaped;
    void reaped
      .finally(() => {
        handles.delete(handle);
        if (reaping === reaped) reaping = undefined;
      })
      .catch(() => undefined);
    return handle.connection;
  };
}

export function createProjectAcpProvider(
  runtime: Pick<StartupRuntime, "launch" | "settings" | "store" | "catalog"> & {
    commandOutput: AcpCommandOutputHub;
  },
  scope: AgentTaskScope,
  engine: AgentEngine,
  source: {
    cache: AcpStartupConfig;
    history: AcpHistory;
    initialization: AcpSessionInitialization;
    handles: Set<AcpAgentHandle>;
    onDiagnostic: ((entry: AcpRuntimeDiagnostic) => void) | undefined;
  },
  previousProvider?: string,
) {
  const provider = new AcpAgentProvider(
    engine,
    scope,
    runtime.store,
    source.history,
    startupAwareAcpConnector(
      runtime,
      scope,
      engine,
      source.cache,
      source.handles,
      previousProvider,
    ),
    previousProvider
      ? undefined
      : initializeStartupAwareSession(source.cache, runtime.settings, engine),
    source.initialization,
    () => source.cache.foreground(engine),
    source.onDiagnostic &&
      ((entry) => source.onDiagnostic?.({ ...entry, provider: engine, projectId: scope.id })),
    runtime.commandOutput,
    () => runtime.catalog.assertAvailable(engine),
  );
  if (engine === CODEFREE_ENGINE || engine === "acp-antigravity-acp")
    provider.readRuntimeVersion = () => runtime.catalog.runtimeVersion(engine);
  return provider;
}
