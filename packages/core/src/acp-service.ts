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

/** 安装器生成的公开诊断。子进程输出、路径和其他内部细节只放在 cause 中。 */
export class AcpAgentInstallError extends Error {
  static from(error: unknown, operation: string): AcpAgentInstallError {
    if (error instanceof AcpAgentInstallError) return error;
    let detail: string | undefined;
    // Fetch 会把系统网络错误包在 cause 中。只公开经过校验的错误码和应用生成的说明。
    for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
      const code = "code" in current ? current.code : undefined;
      if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)) {
        const summary = acpInstallErrorReasons.get(code);
        detail = summary ? `${summary}（${code}）` : code;
        if (summary) break;
      } else if (current.name === "TimeoutError") {
        detail ??= "操作超时";
      } else if (current.name === "AbortError") {
        detail ??= "操作已取消";
      } else if (current instanceof SyntaxError) {
        detail ??= "数据格式无效";
      } else if (typeof code === "number" && Number.isSafeInteger(code)) {
        detail ??= `安装命令退出，退出码 ${String(code)}`;
      }
      current = current.cause;
    }
    return new AcpAgentInstallError(detail ? `${operation}：${detail}` : operation, {
      cause: error,
    });
  }
}

const acpInstallErrorReasons = new Map([
  ["EACCES", "权限不足"],
  ["EPERM", "操作被系统拒绝"],
  ["ENOSPC", "磁盘空间不足"],
  ["EDQUOT", "磁盘配额已用尽"],
  ["EROFS", "文件系统为只读"],
  ["EBUSY", "文件正被其他进程占用"],
  ["ENOENT", "找不到所需文件或命令"],
  ["ENOTDIR", "安装路径中有项目并非目录"],
  ["EEXIST", "文件已存在"],
  ["EIO", "磁盘读写错误"],
  ["E401", "安装源要求身份验证"],
  ["E403", "安装源拒绝访问"],
  ["E404", "安装源找不到所需的软件包"],
  ["ETARGET", "安装源没有所需的软件包版本"],
  ["EBADENGINE", "运行时版本不符合软件包要求"],
  ["ENOTFOUND", "无法解析服务器地址"],
  ["EAI_AGAIN", "域名解析暂时失败"],
  ["ETIMEDOUT", "连接超时"],
  ["UND_ERR_CONNECT_TIMEOUT", "连接超时"],
  ["ECONNRESET", "连接被远程服务器重置"],
  ["ECONNREFUSED", "服务器拒绝连接"],
  ["ENETUNREACH", "网络不可达"],
  ["CERT_HAS_EXPIRED", "服务器证书已过期"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "服务器证书不受信任"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "无法验证服务器证书"],
  ["Z_DATA_ERROR", "压缩数据损坏"],
]);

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
  logout?(): Promise<Record<string, never>>;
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
  list(discover?: boolean, checkUpdates?: boolean): Promise<AcpAgentCatalogPage>;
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
