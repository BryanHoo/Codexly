import type { Page } from "@playwright/test";
import type { CodexlyClient } from "@codexly/client";
import type {
  AcpAgentProfile,
  AcpAgentCatalogPage,
  AcpConfigOption,
  AcpConfigValues,
} from "@codexly/protocol";
import { models, customModels } from "./app-shell-data.js";
import { parseRequestRecord } from "./app-shell-request.js";

export const installedAcpCodex = {
  engine: "codex",
  name: "Codex",
  description: "",
  installed: true,
  enabled: true,
  detected: true,
  environmentKeys: [],
  command: "/bin/codex",
} satisfies AcpAgentCatalogPage["agents"][number];

export const defaultApplicationPreferences = {
  defaultAgent: "codex",
  defaultModel: null,
  commitMessagePrompt: "",
  taskTitlePrompt: "",
  promptOptimizationPrompt: "",
  defaultOpenAppId: null,
  followUpBehavior: "queue",
  pet: { enabled: false, selectedPetId: null },
} satisfies Awaited<ReturnType<CodexlyClient["getApplicationPreferences"]>>;

/** 为 ACP 工作区用例覆盖目录公布的已安装引擎。 */
export async function mockAcpWorkspace(
  page: Page,
  agents: AcpAgentCatalogPage["agents"] = [installedAcpCodex],
): Promise<void> {
  await page.route(/\/v1\/acp\/registry(?:\?.*)?$/u, (route) =>
    route.fulfill({ json: { agents } }),
  );
  await page.route("**/v1/acp/registry/progress", (route) =>
    route.fulfill({ json: { operations: [] } }),
  );
}

/** 页面回归使用原始 ACP 选项与完整更新回执，不能继续请求已退出生产的原生设置接口。 */
export async function mockAcpDefaults(
  page: Page,
  readProfile: () => AcpAgentProfile = () => ({
    engine: "codex",
    protocolVersion: 2,
    authMethods: [],
    authStatus: { kind: "api_key", label: "API Key" },
  }),
): Promise<void> {
  const values: AcpConfigValues = {
    model: "gpt-5.6-sol",
    reasoning: "high",
    approval: "on-request",
    workspace: "workspace-write",
    webSearch: "cached",
    verbosity: "",
  };
  const select = (
    id: string,
    name: string,
    options: { value: string; name: string }[],
  ): AcpConfigOption => ({
    id,
    name,
    type: "select",
    currentValue: String(values[id] ?? ""),
    options,
  });
  const choices = (entries: string[]) => entries.map((value) => ({ value, name: value }));
  const readOptions = () => [
    select(
      "model",
      "模型",
      [...models, ...customModels].map((model) => ({
        value: model.id,
        name: model.displayName,
      })),
    ),
    select(
      "reasoning",
      "思考强度",
      ["最低", "低", "中", "高", "极高"].map((name, index) => ({
        name,
        value: ["minimal", "low", "medium", "high", "xhigh"][index] ?? "",
      })),
    ),
    select("approval", "审批", choices(["on-request", "never"])),
    select("workspace", "工作区", choices(["workspace-write", "danger-full-access"])),
    select("webSearch", "网页搜索", choices(["disabled", "cached", "live"])),
    select("verbosity", "输出详细程度", choices(["", "low", "medium", "high"])),
  ];
  // 设置页直接读取本地快照，刷新连接和保存选项必须反映同一份配置。
  const readDefaults = () => ({
    configOptions: readOptions(),
    defaults: { ...values },
    unmappedLegacy: [],
    invalidDefaults: [],
  });
  await page.route("**/v1/acp/agents/codex/settings-snapshot", (route) =>
    route.fulfill({ json: { profile: readProfile(), defaults: readDefaults() } }),
  );
  await page.route("**/v1/acp/agents/codex/config-cache", (route) =>
    route.fulfill({ json: { configOptions: readOptions(), values: { ...values } } }),
  );
  await page.route("**/v1/acp/agents/codex/defaults", async (route) => {
    if (route.request().method() === "PATCH") {
      const input = parseRequestRecord(route.request().postData());
      if (
        typeof input["configId"] !== "string" ||
        (typeof input["value"] !== "string" && typeof input["value"] !== "boolean")
      )
        throw new Error("Invalid ACP config fixture");
      values[input["configId"]] = input["value"];
      if (input["configId"] === "model") values["reasoning"] = "medium";
    }
    await route.fulfill({ json: readDefaults() });
  });
}
