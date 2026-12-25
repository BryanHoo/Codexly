import { execFileSync } from "node:child_process";
import { publishExecutable } from "./acp-runtime-layout.mjs";
import { mkdir } from "node:fs/promises";

const binary = process.platform === "win32" ? "codexly-web-server.exe" : "codexly-web-server";
await mkdir("dist", { recursive: true });
await publishExecutable(
  "crates/target/release/" + binary,
  `dist/codexly-web-server-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
);

// Windows 前台服务保留控制台信号。计划任务使用无控制台的原生等待入口。
if (process.platform === "win32") {
  execFileSync(
    "rustc",
    [
      "--edition",
      "2024",
      "-C",
      "opt-level=s",
      "-C",
      "strip=symbols",
      "crates/web-server/windows_login.rs",
      "-o",
      "dist/codexly-web-server-login-win32-x64.exe",
    ],
    { stdio: "inherit" },
  );
}
