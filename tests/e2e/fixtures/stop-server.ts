import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";

export async function stopServer(server: ChildProcessWithoutNullStreams): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, "exit");
  // Windows 的 SIGTERM 会直接终止 Node，父进程关闭输入管道才能让夹具清理 Rust 后台。
  server.stdin.end();
  const timeout = setTimeout(() => server.kill("SIGKILL"), 15_000);
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
  }
}
