import { saveCodexProvider } from "./codex-provider-settings.js";
import {
  endpoint,
  readCodexConfig,
  readNativeConnection,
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
      readNativeConnection(engine, store.environment),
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
        ["openai", "anthropic"].includes(provider.providerId) &&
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
    if (
      codex &&
      (saved.providerId !== "openai" || saved.apiType !== "openai" || !endpoint(saved.baseUrl))
    )
      throw new Error("Codex 供应商配置无效");
    const native = codex
      ? await readCodexConfig(this.store.environment ?? process.env, process.cwd())
      : undefined;
    // 只在同一地址复用已有密钥，修复故障供应商时不能把旧凭据发给新地址。
    if (saved.headers === undefined) {
      const previous = codex
        ? undefined
        : (await this.store.read(this.engine)).providers?.[saved.providerId];
      const source = previous ?? (await this.readNative());
      saved.headers = source?.baseUrl === saved.baseUrl ? (source.headers ?? {}) : {};
    }
    await this.#set(connection, saved);
    if (native) {
      await saveCodexProvider(this.store, saved, native.content);
      return this.list(connection);
    }
    await this.store.update(this.engine, (current) => ({
      ...current,
      providers: { ...current.providers, [saved.providerId]: saved },
      disabledProviders: (current.disabledProviders ?? []).filter((id) => id !== saved.providerId),
    }));
    // 已经打开的项目连接保持原路由，保存后需重启以统一所有会话；不打断运行中的聊天。
    this.#restartRequired = true;
    return this.list(connection);
  }
  async disable(connection: AcpConnection, providerId: string): Promise<AcpProviderPage> {
    await this.#disable(connection, providerId);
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
    this.#restartRequired = true;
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
    const handle = await launch({
      ...(signal && { signal }),
      ...(this.engine === "codex" && { codexSession: previous ? { previous } : {} }),
    });
    try {
      signal?.throwIfAborted();
      await this.restore(handle.connection);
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
