import type { AcpAgentSettingsService } from "@codexly/core";
import { prepareClaudeProvider } from "./claude-provider-settings.js";
import { saveCodexProvider } from "./codex-provider-settings.js";
import {
  claudeProvider,
  endpoint,
  readCodexConfig,
  type NativeConnection,
} from "./native-connection.js";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { Value } from "@sinclair/typebox/value";
import {
  AcpProviderConfigSchema,
  type AcpProviderConfig,
  type AcpProviderPage,
  type AgentEngine,
} from "@codexly/protocol";
import type { AcpConnection } from "./connection.js";
import type { AcpAgentHandle, AcpAgentLaunchOptions } from "./agent-launcher.js";
import type { AcpSettingsStore } from "./settings-store.js";

/** 只调用 ACP 的通用供应商接口；协议、请求头和模型查询均由 agent 处理。 */
export class AcpProviderRouting {
  #restartRequired = false;
  constructor(
    readonly engine: AgentEngine,
    readonly store: AcpSettingsStore,
    readonly readNative: () => Promise<NativeConnection | undefined> = () =>
      store.readNative(engine),
  ) {}
  async list(connection: AcpConnection): Promise<AcpProviderPage> {
    if (!connection.initialization.agentCapabilities?.providers)
      throw new Error("ACP agent 不支持供应商配置");
    const { providers } = await connection.transport.agent.request(
      acp.methods.agent.providers.list,
      {},
    );
    const saved = await this.store.inspect(this.engine);
    const native = await this.readNative();
    return {
      restartRequired: this.#restartRequired,
      providers: providers.map((provider) => ({
        providerId: provider.providerId,
        supported: provider.supported,
        required: provider.required,
        ...(!saved.providers?.[provider.providerId] &&
        (this.engine === "codex"
          ? provider.providerId === "openai"
          : this.engine === "claude" && claudeProvider(provider.providerId)) &&
        provider.supported.includes(native?.apiType ?? "") &&
        native?.baseUrl
          ? { current: { apiType: native.apiType, baseUrl: native.baseUrl } }
          : provider.current
            ? { current: { apiType: provider.current.apiType, baseUrl: provider.current.baseUrl } }
            : { current: null }),
      })),
    };
  }
  async #set(connection: AcpConnection, config: AcpProviderConfig): Promise<void> {
    if (!Value.Check(AcpProviderConfigSchema, config)) throw new Error("ACP 供应商配置无效");
    for (const [name, value] of Object.entries(config.headers ?? {})) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name) || /[\r\n\0]/u.test(value))
        throw new Error("ACP 认证请求头无效");
    }
    const url = new URL(config.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new Error("ACP 供应商地址无效");
    const provider = (await this.list(connection)).providers.find(
      (item) => item.providerId === config.providerId,
    );
    if (!provider || !provider.supported.includes(config.apiType))
      throw new Error("ACP 供应商或协议未公布");
    await connection.transport.agent.request(acp.methods.agent.providers.set, config);
  }
  async configure(connection: AcpConnection, config: AcpProviderConfig): Promise<AcpProviderPage> {
    const saved = structuredClone(config);
    const codex = this.engine === "codex";
    const claude = this.engine === "claude" && claudeProvider(saved.providerId, saved.apiType);
    if (
      codex &&
      (saved.providerId !== "openai" || saved.apiType !== "openai" || !endpoint(saved.baseUrl))
    )
      throw new Error("Codex 供应商配置无效");
    const native = codex
      ? await readCodexConfig(this.store.environment ?? process.env, process.cwd())
      : undefined;
    // 只在同一地址复用已有密钥，修复故障供应商时不能把旧凭据发给新地址。
    if (!claude && saved.headers === undefined) {
      const previous = codex
        ? undefined
        : (await this.store.read(this.engine)).providers?.[saved.providerId];
      const source = previous ?? (codex ? await this.readNative() : undefined);
      saved.headers =
        source?.baseUrl === saved.baseUrl && source.apiType === saved.apiType
          ? (source.headers ?? {})
          : {};
    }
    const commit = claude ? await prepareClaudeProvider(this.store, saved) : undefined;
    await this.#set(connection, saved);
    if (commit) {
      await commit();
      return this.list(connection);
    }
    if (native) {
      await saveCodexProvider(this.store, saved, native.content);
      return this.list(connection);
    }
    await this.store.update(this.engine, (current) => ({
      ...current,
      providers: { ...current.providers, [saved.providerId]: saved },
      disabledProviders: (current.disabledProviders ?? []).filter((id) => id !== saved.providerId),
    }));
    this.store.routeUpdated(this.engine);
    this.#restartRequired = !connection.canRestoreSessions;
    return this.list(connection);
  }
  async disable(connection: AcpConnection, providerId: string): Promise<AcpProviderPage> {
    const commit =
      this.engine === "claude" && claudeProvider(providerId)
        ? await prepareClaudeProvider(this.store)
        : undefined;
    await this.#disable(connection, providerId);
    if (commit) {
      await commit();
      return this.list(connection);
    }
    if (this.engine === "codex") {
      await saveCodexProvider(this.store);
      return this.list(connection);
    }
    await this.store.update(this.engine, (current) => ({
      ...current,
      providers: Object.fromEntries(
        Object.entries(current.providers ?? {}).filter(([id]) => id !== providerId),
      ),
      disabledProviders: [...new Set([...(current.disabledProviders ?? []), providerId])],
    }));
    this.store.routeUpdated(this.engine);
    this.#restartRequired = !connection.canRestoreSessions;
    return this.list(connection);
  }
  async #disable(connection: AcpConnection, providerId: string): Promise<void> {
    const provider = (await this.list(connection)).providers.find(
      (item) => item.providerId === providerId,
    );
    if (!provider) throw new Error("ACP 供应商未公布");
    if (provider.required) throw new Error("ACP 必需供应商不能禁用");
    await connection.transport.agent.request(acp.methods.agent.providers.disable, { providerId });
  }
  async launchTask(
    launch: (options: AcpAgentLaunchOptions) => Promise<AcpAgentHandle>,
    previous?: string,
    signal?: AbortSignal,
  ): Promise<AcpAgentHandle> {
    signal?.throwIfAborted();
    const version = this.store.routeVersion(this.engine);
    const handle = await launch({
      ...(signal && { signal }),
      ...(this.engine === "codex" && { codexSession: previous ? { previous } : {} }),
    });
    try {
      signal?.throwIfAborted();
      const { connection } = handle;
      await this.restore(connection);
      const changed = connection.routeChanged;
      connection.routeChanged = () =>
        this.store.routeVersion(this.engine) !== version
          ? Promise.resolve(true)
          : (changed?.call(connection) ?? Promise.resolve(false));
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  async restore(connection: AcpConnection): Promise<void> {
    if (this.engine === "codex") return;
    const saved = await this.store.inspect(this.engine);
    for (const config of Object.values(saved.providers ?? {})) await this.#set(connection, config);
    for (const id of saved.disabledProviders ?? []) await this.#disable(connection, id);
  }
}

export function providerSettings(
  routing: AcpProviderRouting,
  editable: () => Promise<AcpConnection>,
  close: () => Promise<void>,
  run: <T>(action: () => Promise<T>, authentication: boolean) => Promise<T>,
): NonNullable<AcpAgentSettingsService["providers"]> {
  const { engine } = routing;
  const edit = async <T>(work: Promise<T>, nativeClaude: boolean) => {
    try {
      return await work;
    } finally {
      if (engine === "codex" || (engine === "claude" && nativeClaude)) await close();
    }
  };
  return {
    list: () => run(async () => routing.list(await editable()), true),
    configure: (config) =>
      run(
        async () =>
          edit(
            routing.configure(await editable(), config),
            claudeProvider(config.providerId, config.apiType),
          ),
        true,
      ),
    disable: (id) =>
      run(async () => edit(routing.disable(await editable(), id), claudeProvider(id)), true),
  };
}
