import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { binary } from "./rust-web-server.js";

const cli = resolve("dist/cli.js");
const password = "Strong-Lan_Pass9!";
function invoke(args: string[], env = process.env) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 10000, env });
}

it("薄入口透传帮助、版本和错误退出状态，参数错误不泄露密码", () => {
  for (const arg of ["--version", "version", "-V"])
    expect(invoke([arg]).stdout).toBe(`Codexly ${manifest.version}\n`);
  for (const cmd of ["version", "start", "doctor", "autostart"])
    expect(invoke([cmd, "--", "--help"]).stdout).toContain("Usage: codexly " + cmd);
  for (const args of [
    ["unknown"],
    ["--version", "unexpected"],
    ["start", "--port", "0"],
    ["start", "--port", "1", "--port", "2"],
    ["start", "--lan-password", password],
    ["start", "--lan", "--lan-password=" + password],
    ["start", "--lan", "--allow-external-files", "--workspace", "."],
    ["autostart", "enable"],
  ]) {
    const result = invoke(args);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout + result.stderr).not.toContain(password);
  }
});

interface State {
  controlPort: number;
  token: string;
  phase: string;
  port: number;
  localPort: number;
  pid: number;
}
async function control(state: State, token: string) {
  const socket = createConnection(state.controlPort, "127.0.0.1");
  let result = "";
  socket.setTimeout(3000, () => socket.destroy());
  socket.setEncoding("utf8").on("data", (data: string) => {
    result += data;
  });
  const end = once(socket, "close");
  socket.write(JSON.stringify({ token, action: "stop" }) + "\n");
  await end;
  return result;
}

it.for([false, true])(
  "托管启动沿用 v1 配置，拒绝重复实例与未认证停止，旧格式=%s",
  { timeout: 30000 },
  async (legacy, { onTestFinished }) => {
    const home = await mkdtemp(join(tmpdir(), "codexly native "));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: home,
      XDG_CONFIG_HOME: home,
      LOCALAPPDATA: home,
      CODEXLY_LAN_PASSWORD: "invalid",
      CODEXLY_PORT: "invalid",
      CODEXLY_WORKSPACE: "invalid",
    };
    const root =
      process.platform === "darwin"
        ? join(home, "Library/Application Support/Codexly/autostart")
        : join(home, process.platform === "win32" ? "Codexly" : "codexly", "autostart");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const config = join(root, "config.json");
    const args = ["autostart", "run", "--config", config];
    const read = async () =>
      JSON.parse(await readFile(join(root, "runtime.json"), "utf8")) as State;
    await writeFile(
      config,
      JSON.stringify({
        version: 1,
        node: process.execPath,
        cli,
        home,
        environment: {},
        start: { noOpen: true, port: 43120, lan: true, lanPassword: password },
      }),
      { mode: 0o600 },
    );
    // 历史路径刻意不存在，确保兼容入口没有执行旧 Node 或脚本。
    const hidden = !legacy && process.platform === "win32";
    const child = spawn(
      hidden ? resolve("dist/codexly-web-server-login-win32-x64.exe") : binary,
      legacy
        ? ["--autostart", join(home, "missing-node"), join(home, "missing-cli"), ...args]
        : args,
      { env },
    );
    const exit = once(child, "exit");
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (text: string) => {
        output += text;
      });
    try {
      await vi.waitFor(
        async () => {
          expect((await read()).phase, output).toBe("ready");
        },
        {
          timeout: 15000,
        },
      );
      const state = await read();
      if (hidden) expect(state.pid).not.toBe(child.pid);
      else expect(state.pid).toBe(child.pid);
      expect(invoke(args, env).status).toBe(1);
      expect(invoke(["autostart", "credentials"], env).stdout.trim()).toBe(password);
      expect(await control(state, "wrong")).toBe("");
      expect(
        await (await fetch(`http://127.0.0.1:${String(state.port)}/v1/access`)).json(),
      ).toMatchObject({ mode: "lan", authenticated: false });
      expect(state.localPort).toBeGreaterThan(0);
      expect(state.localPort).not.toBe(state.port);
      const local = `http://127.0.0.1:${String(state.localPort)}`;
      expect(await (await fetch(local + "/v1/access")).json()).toMatchObject({
        mode: "local",
        authenticated: true,
      });
      expect((await fetch(local + "/v1/projects")).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${String(state.port)}/v1/projects`)).status).toBe(401);
      const result = await control(state, state.token);
      expect(result).not.toContain(state.token);
      expect(await exit).toEqual([0, null]);
      await expect(fetch(local + "/v1/health")).rejects.toThrow();
      expect((await read()).phase).toBe("stopped");
      const log = invoke(["autostart", "logs"], env).stdout;
      expect(log).toContain("web_app_stopped");
      expect(log + output + JSON.stringify(state)).not.toContain(password);
    } finally {
      child.kill();
      await exit;
    }
  },
);
