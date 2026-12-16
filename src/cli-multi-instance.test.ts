import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// quarantine: https://nodejs.org/docs/latest-v24.x/api/process.html#processexecvefile-args-env 仅 POSIX 能验证 execve 保留 PID 和信号，Windows 交接由后台集成测试覆盖。
it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "Rust owns the original CLI PID, port fallback and independent shutdown",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "cli-instances-"));
    const start = (port: number, open = false) => {
      const child = spawn(
        process.execPath,
        ["dist/cli.js", "start", "--port", String(port), ...(open ? [] : ["--no-open"])],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            HOME: home,
            CODEX_HOME: home,
            PATH: home,
            CODEXLY_STARTUP_UPDATE_APPLIED: "1",
          },
        },
      );
      let out = "",
        err = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        out += text;
      });
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        err += text;
      });
      const exit = once(child, "exit");
      return {
        child,
        exit,
        err: () => err,
        async ready() {
          await vi.waitFor(
            () => {
              expect(out, err).toContain("访问地址: http://127.0.0.1:");
            },
            {
              timeout: 15000,
            },
          );
          const url = /http:\/\/127\.0\.0\.1:\d+/u.exec(out)?.[0] ?? "";
          expect((await fetch(url + "/v1/health")).ok).toBe(true);
          const command = execFileSync("ps", ["-p", String(child.pid), "-o", "command="], {
            encoding: "utf8",
          });
          expect(command).toContain("codexly-web-server-");
          return url;
        },
      };
    };
    const first = start(43690);
    const running = [first];
    try {
      const url = await first.ready();
      const port = Number(new URL(url).port);
      const second = start(port, true);
      running.push(second);
      const other = await second.ready();
      expect(Number(new URL(other).port)).toBeGreaterThan(port);
      await vi.waitFor(() => {
        expect(second.err()).toContain("无法自动打开浏览器");
      });
      expect(second.err()).toContain("已自动切换到端口");
      expect((await fetch(url + "/v1/acp/registry/progress")).ok).toBe(true);
      first.child.kill("SIGTERM");
      expect(await first.exit).toEqual([0, null]);
      const log = await readFile(join(home, ".codexly", "logs", `web-${String(port)}.log`), "utf8");
      expect(log).toContain("SIGTERM");
      expect(log).toContain("web_app_stopped");
      expect((await fetch(other + "/v1/health")).ok).toBe(true);
      const next = start(port);
      running.push(next);
      expect(await next.ready()).toBe(url);
    } finally {
      for (const instance of running) instance.child.kill("SIGINT");
      await Promise.all(running.map((instance) => instance.exit));
      await rm(home, { recursive: true, force: true });
    }
  },
);
