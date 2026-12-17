import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { launchServer, type LaunchOptions } from "./cli-launch.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("./rust-web-server.js", () => ({ binary: "server.exe", serverConfig: () => ({}) }));

afterEach(() => {
  vi.unstubAllGlobals();
  spawn.mockReset();
});

function start(managed?: LaunchOptions["managed"]) {
  const terminal = Object.assign(new EventEmitter(), {
    platform: "win32",
    env: {},
    stdout: new PassThrough(),
  });
  vi.stubGlobal("process", terminal);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    unref: vi.fn(),
  });
  spawn.mockReturnValue(child);
  let output = "";
  terminal.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  const done = launchServer({
    applicationDirectory: "data",
    environment: {},
    staticRoot: "web",
    host: "127.0.0.1",
    port: 3210,
    openBrowser: false,
    color: false,
    lanUrls: [],
    showCode: false,
    ...(managed && { managed }),
  });
  return { child, terminal, done, output: () => output };
}

it("Windows 前台启动持续转发就绪后的输出，等待控制台中断后的服务收尾", async () => {
  const { child, terminal, done, output } = start();
  const announced = once(terminal.stdout, "data");
  child.stdout.write("启动\nCODEXLY_READY\n");
  await announced;
  expect(child.unref).not.toHaveBeenCalled();
  expect(terminal.emit("SIGINT")).toBe(true);
  child.stdout.write("清理中\n");
  child.emit("exit", 0);
  child.stdout.end("完成\n");
  child.emit("close", 0);
  await done;
  expect(output()).toBe("启动\n清理中\n完成\n");
  expect(terminal.listenerCount("SIGINT")).toBe(0);
});

it("只识别独立的就绪行，保留同一数据块内的后续日志并报告运行失败", async () => {
  const { child, done, output } = start();
  child.stdout.write("日志 CODEXLY_READY\nCODEXLY_");
  child.stdout.write("READY\r\n运行中\n");
  child.emit("exit", 1);
  child.emit("close", 1);
  await expect(done).rejects.toThrow("运行");
  expect(output()).toBe("日志 CODEXLY_READY\n运行中\n");
});

it("Windows 托管启动在收到完整就绪行后脱离服务", async () => {
  const { child, done } = start({
    root: "data",
    state: {
      pid: 1,
      controlPort: 1,
      token: "test",
      startedAt: "",
      phase: "starting",
      lan: false,
      configHash: "",
    },
  });
  child.stdout.write("CODEXLY_");
  child.stdout.write("READY\n后续输出\n");
  await done;
  expect(child.unref).toHaveBeenCalledOnce();
  expect(child.stdout.destroyed).toBe(true);
});

it("就绪前退出仍报告启动失败并移除中断监听", async () => {
  const { child, terminal, done } = start();
  child.emit("exit", 0);
  child.emit("close", 0);
  await expect(done).rejects.toThrow("启动失败");
  expect(terminal.listenerCount("SIGINT")).toBe(0);
});
