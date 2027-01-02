import { expect, test, vi } from "vitest";
import { CodexlyClient } from "./http-client.js";

const id = "12345678-9abc-4def-8fed-cba987654321";
const baseUrl = "https://host.test";
const prefix = `/v1/connections/${id}`;

const prompt = {
  type: "acp-prompt" as const,
  input: { type: "prompt" as const, text: "hello", attachments: [], skills: [] },
};

test("明确的拒绝不查回执，查不到的提交保留原错误且不会重发", async () => {
  const missing = Response.json(
    { code: "TASK_NOT_FOUND", message: "not found", retryable: false },
    { status: 404 },
  );
  const lost = new TypeError("lost response");
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(missing.clone())
    .mockRejectedValueOnce(lost)
    .mockResolvedValueOnce(missing);
  const client = new CodexlyClient({ baseUrl, fetch }).forConnection(id);
  await expect(client.submitTask("temporary", prompt)).rejects.toMatchObject({ status: 404 });
  await expect(client.submitTask("temporary", prompt)).rejects.toBe(lost);
  const submit = baseUrl + prefix + "/v1/temporary/submissions";
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([submit, submit, submit + "/receipt"]);
  const key = (index: number) =>
    new Headers(fetch.mock.calls[index]?.[1]?.headers).get("idempotency-key");
  expect(key(1)).toBeTruthy();
  expect(key(1)).toBe(key(2));
});

test("手动重连复用订阅者，取消核对和关闭末个订阅均不额外保活", async () => {
  const sockets: (EventTarget & { close: () => void })[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new TypeError("offline"));
  const client = new CodexlyClient({
    baseUrl,
    fetch,
    webSocketFactory: () => {
      const socket = Object.assign(new EventTarget(), { close: vi.fn() });
      sockets.push(socket);
      return socket;
    },
  }).forConnection(id);
  const listener = vi.fn();
  const stop = client.subscribeWorkbenchChanges(listener);
  const stop2 = client.subscribeWorkbenchChanges(vi.fn());
  const ready = () =>
    new MessageEvent("message", { data: JSON.stringify({ type: "workbench.ready" }) });
  sockets[0]?.dispatchEvent(ready());
  sockets[0]?.dispatchEvent(new CloseEvent("close", { code: 1002 }));
  client.reconnectWorkbench();
  expect(sockets).toHaveLength(2);
  sockets[1]?.dispatchEvent(ready());
  expect(listener).toHaveBeenCalledTimes(2);
  stop2();
  const controller = new AbortController();
  const pending = client.submitTask("temporary", prompt, { signal: controller.signal });
  await vi.waitFor(() => {
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const next = client.submitTask("temporary", prompt);
  await vi.waitFor(() => {
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  stop();
  await expect(next).rejects.toThrow("offline");
  expect(sockets[1]?.close).toHaveBeenCalledOnce();
});

test("管理只走本机，资源、授权撤销和事件被隔离在单个连接", async () => {
  const socket = Object.assign(new EventTarget(), { close: vi.fn() });
  const webSocketFactory = vi.fn(() => socket as unknown as WebSocket);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { authenticated: true, mode: "local", version: 1 },
        { headers: { "x-codexly-connections": "1" } },
      ),
    )
    .mockResolvedValueOnce(Response.json({ revision: id, data: [] }))
    .mockResolvedValueOnce(Response.json({ revision: id, data: [] }))
    .mockResolvedValueOnce(
      Response.json(
        { code: "ACCESS_DENIED", message: "denied", retryable: false },
        { status: 401 },
      ),
    );
  const client = new CodexlyClient({
    baseUrl,
    fetch,
    webSocketFactory,
    resourceBaseUrl: () => "asset://localhost",
  });
  const main = vi.fn();
  const remote = vi.fn();
  const stop = client.subscribeUnauthorized(main);
  expect((await client.getAccessStatus()).serverConnections).toBe(true);
  const { revision } = await client.getServerConnections();
  const change = { type: "add", name: "B", address: "192.168.1.2:1234", code: "secret" } as const;
  await client.updateServerConnections(revision, change);
  expect(fetch.mock.calls[2]?.[0]).toBe(baseUrl + "/v1/connections");
  const init = fetch.mock.calls[2]?.[1];
  expect(init?.method).toBe("PATCH");
  expect(new Headers(init?.headers).has("idempotency-key")).toBe(false);
  expect(init?.body).toBe(JSON.stringify({ revision, change }));
  const other = client.forConnection(id);
  expect(() => client.forConnection("../")).toThrow();
  expect(() => other.forConnection(id)).toThrow();
  const stopOther = other.subscribeUnauthorized(remote);
  await expect(other.listProjects()).rejects.toMatchObject({ status: 401 });
  expect(fetch.mock.calls[3]?.[0]).toBe(baseUrl + prefix + "/v1/projects");
  expect(main).not.toHaveBeenCalled();
  expect(remote).toHaveBeenCalledOnce();
  expect(other.getProjectAttachmentUrl("temporary", "abc")).toBe(
    "asset://localhost" + prefix + "/v1/temporary/attachments/abc",
  );
  const disconnect = vi.fn();
  const stopEvents = other.subscribeWorkbenchChanges(vi.fn(), disconnect);
  expect(webSocketFactory).toHaveBeenCalledWith(
    "wss://host.test" + prefix + "/v1/workbench/events",
  );
  socket.dispatchEvent(new CloseEvent("close", { code: 1008 }));
  expect(disconnect).toHaveBeenCalledWith(1008);
  stopEvents();
  stopOther();
  stop();
});
