import type {
  AcpAgentCatalogPage,
  AcpAgentCatalogProgress,
  AcpAgentRegistration,
} from "@codexly/protocol";
import type {
  AcpAuthCredentials,
  AcpAuthElicitationRequest,
  AcpAuthElicitationResponse,
  AcpConfigPreview,
  AcpConfigPreviewRequest,
  AcpAgentProfile,
  AcpSettingsSnapshot,
  AcpConfigValues,
  AcpDefaults,
  AgentEngine,
  AgentQuotaView,
} from "@codexly/protocol";
import type { AcpProviderConfig, AcpProviderPage } from "@codexly/protocol";
import type { AgentTaskScope } from "./agent-task-scope.js";

/** 厂商已确认启动需要用户登录，宿主只转发固定错误码。 */
export class AcpAuthenticationRequiredError extends Error {
  constructor() {
    super("ACP_AUTH_REQUIRED");
    this.name = "AcpAuthenticationRequiredError";
  }
}

/** 两端共享 ACP 原生认证与默认设置；不暴露厂商账号、配置文件或私有 RPC。 */
export interface AcpAgentSettingsService {
  readonly providers?: {
    list(): Promise<AcpProviderPage>;
    configure(config: AcpProviderConfig): Promise<AcpProviderPage>;
    disable(providerId: string): Promise<AcpProviderPage>;
  };

  previewConfig?(
    cwd: string,
    input: AcpConfigPreviewRequest,
    signal?: AbortSignal,
    scope?: AgentTaskScope,
  ): Promise<AcpConfigPreview>;
  inspect(): Promise<AcpAgentProfile>;
  authenticate(
    methodId: string,
    signal?: AbortSignal,
    credentials?: AcpAuthCredentials,
    attemptId?: string,
  ): Promise<Record<string, never>>;
  authElicitation?(input: AcpAuthElicitationRequest): AcpAuthElicitationResponse;
  readQuota?(signal?: AbortSignal): Promise<AgentQuotaView>;
  readDefaults(): Promise<AcpDefaults>;
  updateDefaults(values: AcpConfigValues): Promise<AcpDefaults>;
  setDefaultConfig(configId: string, value: string | boolean): Promise<AcpDefaults>;
}
export interface AcpAgentCatalogService {
  refresh?(): Promise<AcpAgentCatalogPage>;
  list(discover?: boolean): Promise<AcpAgentCatalogPage>;
  progress?(): AcpAgentCatalogProgress;
  update?(engine: AgentEngine): Promise<void>;
  remove?(engine: AgentEngine): Promise<void>;
  install(engine: AgentEngine): Promise<void>;
  configure(input: AcpAgentRegistration): Promise<void>;
}
export type AcpAgentServices = Readonly<Record<AgentEngine, AcpAgentSettingsService>> & {
  readonly catalog?: AcpAgentCatalogService;
  readonly startupConfig?: {
    read(engine: AgentEngine): Promise<AcpConfigPreview | null>;
    refresh(engine: AgentEngine, signal?: AbortSignal): Promise<AcpConfigPreview | null>;
    importHistory?(engine: AgentEngine, signal?: AbortSignal): Promise<void>;
    settings?: {
      read(engine: AgentEngine): Promise<AcpSettingsSnapshot | null>;
      refresh(engine: AgentEngine, signal?: AbortSignal): Promise<AcpSettingsSnapshot>;
    };
  };
};
