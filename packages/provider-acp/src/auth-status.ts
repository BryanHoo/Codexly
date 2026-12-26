import { Value } from "@sinclair/typebox/value";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { AcpAuthStatusSchema, type AcpAuthStatus } from "@codexly/protocol";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function text(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) return;
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) < 32) return;
  }
  return value;
}

/** 官方 adapter 的连接级身份通知；只摘取展示字段，不转发任何 vendor 数据或凭据。 */
export class AcpAuthStatusTracker {
  #status: AcpAuthStatus | undefined;
  #standard: AcpAuthStatus | undefined;
  #received = false;
  readonly #confirmed = Promise.withResolvers<undefined>();
  #resolve: (() => void) | undefined;
  #closed = false;
  readonly #first = new Promise<void>((resolve) => {
    this.#resolve = resolve;
  });
  register(client: ReturnType<typeof acp.client>) {
    return client
      .onNotification(acp.methods.client.auth.statusUpdate, ({ params }) => {
        this.#updateStandard(params);
      })
      .onNotification(
        "_auth/status_update",
        (value: unknown) => value,
        ({ params }) => {
          this.update(params);
        },
      );
  }

  // 标准通知是完整快照。账号字段只用于展示，未知状态必须清除上一次的登录结果。
  #updateStandard({ state, accounts }: acp.AuthStatusResponse): void {
    if (this.#closed) return;
    this.#received = true;
    if (state === "authenticated") {
      const active =
        accounts?.find((item) => item.active) ?? accounts?.find((item) => item.active == null);
      const email = text(active?.email);
      const organization = text(active?.organization);
      const detail = text(active?.description);
      // Claude 的标准账号元数据只用于区分凭据类型和展示套餐，不能改变 ACP 登录状态。
      const claude = record(active?._meta?.["claudeCode"]);
      const kind = claude?.["kind"];
      const plan = kind === "account" ? text(claude?.["plan"]) : undefined;
      const account = {
        ...(email && { email }),
        ...(organization && { organization }),
        ...(plan && { plan }),
      };
      this.#standard = {
        kind: kind === "api_key" || kind === "gateway" || kind === "external" ? kind : "account",
        label: text(active?.label) ?? "已登录",
        ...(detail && { detail }),
        ...(Object.keys(account).length > 0 && { account }),
      };
    } else if (state === "unauthenticated") {
      this.#standard = { kind: "none", label: "未登录" };
    } else if (state === "not_required") {
      this.#standard = { kind: "external", label: "无需登录" };
    } else {
      this.#standard = undefined;
      return;
    }
    this.#confirmed.resolve(undefined);
  }

  async readStandard(transport: acp.ClientConnection): Promise<AcpAuthStatus | undefined> {
    if (this.#standard || this.#closed) return this.#standard;
    const deadline = AbortSignal.timeout(5500);
    const result = this.#received
      ? undefined
      : await transport.agent
          .request(
            acp.methods.agent.auth.status,
            {},
            {
              cancellationSignal: deadline,
              stopWaitingOnCancel: true,
            },
          )
          .catch(() => undefined);
    // 查询期间的主动推送比发出请求时的快照更新。仅查询失败且没有标准通知时兼容旧扩展。
    if (!this.#received) {
      if (!result) return this.#status;
      this.#updateStandard(result);
    }
    if (!deadline.aborted) {
      const done = () => {
        this.#confirmed.resolve(undefined);
      };
      deadline.addEventListener("abort", done, { once: true });
      await this.#confirmed.promise;
      deadline.removeEventListener("abort", done);
    }
    return this.#standard;
  }

  update(notification: unknown): void {
    if (this.#closed) return;
    const status = record(record(notification)?.["authStatus"]);
    if (!status) return;
    const account = record(status["account"]);
    const safe = {
      kind: status["kind"],
      label: text(status["label"]),
      ...(text(status["detail"]) ? { detail: text(status["detail"]) } : {}),
      ...(account
        ? {
            account: Object.fromEntries(
              ["email", "organization", "plan"].flatMap((key) => {
                const value = text(account[key]);
                return value ? [[key, value]] : [];
              }),
            ),
          }
        : {}),
    };
    if (!Value.Check(AcpAuthStatusSchema, safe)) return;
    this.#status = safe;
    this.#resolve?.();
  }
  async read(supported: boolean, timeoutMs = 5500): Promise<AcpAuthStatus | undefined> {
    if (this.#status || !supported || this.#closed) return this.#status;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // 两个官方 adapter 都异步读取原生账号；只等待首次推送，不创建模型会话或轮询。
      await Promise.race([
        this.#first,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref();
        }),
      ]);
      return this.#status;
    } finally {
      clearTimeout(timer);
    }
  }
  close(): void {
    this.#closed = true;
    this.#confirmed.resolve(undefined);
    this.#resolve?.();
  }
}
