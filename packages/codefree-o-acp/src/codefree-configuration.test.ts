import { expect, it, vi } from "vitest";
import { clearCodefreeConfiguration, readCodefreeConfiguration } from "./codefree-configuration.js";
import type { CodefreeServer } from "./codefree-server.js";

function backend() {
  let revision = 0;
  return {
    json: vi.fn((path: string) =>
      Promise.resolve(
        path === "/agent"
          ? [{ name: "build" }]
          : { providers: [{ id: "p", models: { [++revision]: { name: "model" } } }], default: {} },
      ),
    ),
  };
}

it("并发会话共享同一目录的配置快照，选值、审批和其他目录互不影响", async () => {
  const server = backend() as unknown as CodefreeServer;
  const read = (cwd = "a") => readCodefreeConfiguration(server, cwd);
  const [one, two] = await Promise.all([read(), read()]);
  expect(two.models).toEqual(one.models);
  const model = one.configOptions[0];
  if (!model) throw new Error("缺少模型");
  model.currentValue = "changed";
  one.configOptions.pop();
  expect(two.configOptions).toHaveLength(2);
  expect((await read()).configOptions[0]?.currentValue).toBe("p/1");
  expect((await read("b")).models[0]?.value).toBe("p/2");
  expect(
    (await readCodefreeConfiguration(backend() as unknown as CodefreeServer, "b")).models[0]?.value,
  ).toBe("p/1");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
  try {
    expect((await read()).models[0]?.value).toBe("p/3");
  } finally {
    clock.mockRestore();
  }
  clearCodefreeConfiguration(server);
  expect((await read()).models[0]?.value).toBe("p/4");
});

it("配置超时后允许下次会话重新加载", async () => {
  const mock = backend();
  const server = mock as unknown as CodefreeServer;
  mock.json.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
  await expect(readCodefreeConfiguration(server, "a")).rejects.toThrow("配置读取超时");
  expect((await readCodefreeConfiguration(server, "a")).models).toHaveLength(1);
});
