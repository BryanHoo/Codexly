import { Toaster } from "@codexly/ui/core/toaster";
import { vi } from "vitest";
import { render } from "./render-component.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AcpAgentProfile,
  AcpAuthElicitationRequest,
  AcpAuthElicitationResponse,
  AcpProviderConfig,
  AcpSettingsSnapshot,
} from "@codexly/protocol";
import { GlobalSettingsPage as WebPage } from "../../../apps/web/src/features/settings/components/global-settings-page.js";
import type { SettingsClient } from "../../../apps/web/src/features/settings/components/global-settings-page-contracts.js";
import { GlobalSettingsPage as NativePage } from "../../src/features/settings/components/global-settings-page.js";
import { nativeClient } from "../../src/features/projects/project-queries.js";
import { changeAppLanguage as webLanguage } from "../../../apps/web/src/i18n/i18n.js";
import { changeAppLanguage as nativeLanguage } from "../../src/i18n/i18n.js";
import "../../src/shared/styles/globals.css";

export async function fixture(
  platform: "web" | "desktop",
  language: "zh-CN" | "en" = "zh-CN",
  source: "native" | "application" | "disconnected" = "native",
  snapshotRefresh?: ReturnType<typeof vi.fn<() => Promise<AcpSettingsSnapshot | null>>>,
) {
  await Promise.all([webLanguage(language), nativeLanguage(language)]);
  let connection: AcpAgentProfile["connection"] =
    source === "disconnected"
      ? undefined
      : {
          source,
          providerId: "openai",
          baseUrl: "https://global-custom.example/v1",
          apiType: "openai",
          hasCredentials: true,
        };
  let account: AcpAgentProfile["authStatus"] =
    source === "disconnected"
      ? { kind: "none", label: "Not signed in" }
      : { kind: "gateway", label: "Custom model gateway", detail: "OpenAI" };
  const page = () => ({
    providers: [
      {
        providerId: "openai",
        supported: ["openai", "openai-chat-completions"],
        required: false,
        current: {
          apiType: connection?.apiType ?? "openai",
          baseUrl: connection?.baseUrl ?? "https://api.openai.com/v1",
        },
      },
    ],
    restartRequired: false,
  });
  const client = {
    installAcpAgent: vi.fn<typeof nativeClient.installAcpAgent>(),
    configureAcpAgent: vi.fn<typeof nativeClient.configureAcpAgent>(),
    getAcpAgentCatalog: vi.fn<typeof nativeClient.getAcpAgentCatalog>(async () => ({
      agents: [
        {
          engine: "codex" as const,
          name: "Codex",
          description: "",
          installed: true,
          enabled: true,
          detected: true,
          environmentKeys: [],
          command: "/bin/codex",
        },
      ],
    })),
    getAcpAgent: vi.fn<typeof nativeClient.getAcpAgent>(async (): Promise<AcpAgentProfile> => ({
      engine: "codex",
      protocolVersion: 2,
      providerConfiguration: true,
      ...(connection ? { connection } : {}),
      ...(account ? { authStatus: account } : {}),
      authMethods: [
        { id: "api-key", name: "API Key" },
        { id: "chat-gpt", name: "ChatGPT" },
      ],
    })),
    getAcpProviders: vi.fn<typeof nativeClient.getAcpProviders>(async () => page()),
    configureAcpProvider: vi.fn<typeof nativeClient.configureAcpProvider>(
      async (_engine: string, config: AcpProviderConfig) => {
        connection = {
          source: "application",
          providerId: config.providerId,
          apiType: config.apiType,
          baseUrl: config.baseUrl,
          hasCredentials: true,
        };
        return page();
      },
    ),
    logoutAcpAgent: vi.fn<typeof nativeClient.logoutAcpAgent>(async () => {
      connection = undefined;
      account = { kind: "none", label: "Not signed in" };
      return {};
    }),
    authenticateAcpAgent: vi.fn<typeof nativeClient.authenticateAcpAgent>(
      async (
        _engine: string,
        method: string,
        _options?: { signal?: AbortSignal; credentials?: { apiKey?: string }; attemptId?: string },
      ) => {
        connection = undefined;
        account =
          method === "api-key"
            ? { kind: "api_key", label: "OpenAI API key" }
            : { kind: "account", label: "ChatGPT Pro", account: { email: "user@example.com" } };
        return {};
      },
    ),
    acpAuthElicitation: vi.fn<typeof nativeClient.acpAuthElicitation>(
      (_engine: string, _input: AcpAuthElicitationRequest): Promise<AcpAuthElicitationResponse> =>
        Promise.resolve([]),
    ),
    getAcpDefaults: vi.fn<typeof nativeClient.getAcpDefaults>(async () => ({
      configOptions: [
        {
          id: "reasoning_effort",
          name: "Reasoning effort",
          category: "thought_level",
          type: "select" as const,
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ],
      defaults: {},
      unmappedLegacy: [],
      invalidDefaults: [],
    })),
    setAcpDefaultConfig: vi.fn<typeof nativeClient.setAcpDefaultConfig>(
      async (_engine: string, _id: string, value: string | boolean) => ({
        configOptions: [
          {
            id: "reasoning_effort",
            name: "Reasoning effort",
            category: "thought_level",
            type: "select" as const,
            currentValue: String(value),
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
        defaults: {},
        unmappedLegacy: [],
        invalidDefaults: [],
      }),
    ),
  };
  const getSnapshot = vi.fn<() => Promise<AcpSettingsSnapshot | null>>(async () => ({
    profile: await client.getAcpAgent("codex"),
    ...(connection || account?.kind === "account" || account?.kind === "api_key"
      ? { defaults: await client.getAcpDefaults() }
      : {}),
  }));
  const fullClient = {
    ...client,
    getAcpSettingsSnapshot: getSnapshot,
    refreshAcpSettingsSnapshot: snapshotRefresh ?? getSnapshot,
  };
  const spies =
    platform === "desktop"
      ? [
          vi
            .spyOn(nativeClient, "getAcpAgentCatalog")
            .mockImplementation(client.getAcpAgentCatalog),
          vi.spyOn(nativeClient, "getAcpAgent").mockImplementation(client.getAcpAgent),
          vi.spyOn(nativeClient, "getAcpSettingsSnapshot").mockImplementation(getSnapshot),
          vi
            .spyOn(nativeClient, "refreshAcpSettingsSnapshot")
            .mockImplementation(fullClient.refreshAcpSettingsSnapshot),
          vi.spyOn(nativeClient, "getAcpProviders").mockImplementation(client.getAcpProviders),
          vi
            .spyOn(nativeClient, "configureAcpProvider")
            .mockImplementation(client.configureAcpProvider),
          vi.spyOn(nativeClient, "logoutAcpAgent").mockImplementation(client.logoutAcpAgent),
          vi
            .spyOn(nativeClient, "authenticateAcpAgent")
            .mockImplementation(client.authenticateAcpAgent),
          vi
            .spyOn(nativeClient, "acpAuthElicitation")
            .mockImplementation(client.acpAuthElicitation),
          vi.spyOn(nativeClient, "getAcpDefaults").mockImplementation(client.getAcpDefaults),
          vi
            .spyOn(nativeClient, "setAcpDefaultConfig")
            .mockImplementation(client.setAcpDefaultConfig),
        ]
      : [];
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props = {
    agentRuntime: "acp" as const,
    initialSection: "acp" as const,
    apps: [],
    models: [],
    error: null,
    isPending: false,
    onClose: vi.fn<() => void>(),
    onRetry: vi.fn<() => void>(),
    onSave: vi.fn<() => Promise<void>>(),
  };
  const screen = await render(
    <QueryClientProvider client={query}>
      <Toaster />
      {platform === "web" ? (
        <WebPage {...props} client={fullClient as unknown as SettingsClient} />
      ) : (
        <NativePage {...props} />
      )}
    </QueryClientProvider>,
  );
  return {
    screen,
    client: fullClient,
    query,
    onClose: props.onClose,
    async close() {
      await screen.unmount();
      query.clear();
      spies.forEach((spy) => spy.mockRestore());
    },
  };
}
