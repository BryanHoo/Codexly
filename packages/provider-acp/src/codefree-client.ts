import { AcpAuthenticationRequiredError } from "@codexly/core";
import { AcpSessionConfigSchema } from "@codexly/protocol";
import { Value } from "@sinclair/typebox/value";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type { AcpAgentHandle, AcpAgentLaunchOptions } from "./agent-launcher.js";
import { CODEFREE_LOGIN } from "./codefree-authorization.js";
import { nativeAcpModelRefresh } from "./model-refresh.js";

export async function connectCodefree(handle: AcpAgentHandle, options: AcpAgentLaunchOptions) {
  const { connection } = handle;
  const meta = connection.initialization._meta;
  if (meta?.["codexly.dev/codefree"] !== 1) return handle;
  const agent = connection.transport.agent;
  // 普通连接只读登录状态。授权链接由当前请求的 stderr 回调校验，不能进入诊断日志。
  if (meta["codexly.dev/signedIn"] !== true) {
    if (!options.codefreeLogin) throw new AcpAuthenticationRequiredError();
    await agent.request(
      acp.methods.agent.authenticate,
      { methodId: CODEFREE_LOGIN },
      options.signal
        ? { cancellationSignal: options.signal, stopWaitingOnCancel: true }
        : undefined,
    );
  }
  nativeAcpModelRefresh.set(connection, async (id, model) => {
    const result = await agent.request("_codefree/refreshModel", { id, model });
    if (!result) return;
    if (!Value.Check(AcpSessionConfigSchema, result)) throw new Error("CodeFree O 模型配置无效");

    await connection.cacheSessionConfiguration(id, result);
    return result;
  });
  return handle;
}
