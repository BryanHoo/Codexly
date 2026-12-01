import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";

import type { ProjectOpenPlatform } from "@codexly/protocol";

import scripts from "../../protocol/src/project-open-icon-scripts.json" with { type: "json" };

const execFileAsync = promisify(execFile);
const iconPattern = /^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/u;

export async function loadProjectOpenIcons(
  platform: ProjectOpenPlatform,
  paths: Readonly<Record<string, string>>,
): Promise<ReadonlyMap<string, string>> {
  if (platform !== process.platform || Object.keys(paths).length === 0) return new Map();

  const input = JSON.stringify(paths);
  const script = scripts[platform].join("\n");
  const options = { timeout: 2_000, maxBuffer: 512 * 1024, windowsHide: true };
  try {
    // 每次能力探测只启动一个系统进程，路径按数据传入，避免逐项启动或由 Shell 解释。
    const { stdout } =
      platform === "win32"
        ? await execFileAsync(
            win32.join(
              process.env["SystemRoot"] ?? "C:\\Windows",
              "System32/WindowsPowerShell/v1.0/powershell.exe",
            ),
            [
              "-NoProfile",
              "-NonInteractive",
              "-EncodedCommand",
              Buffer.from(script, "utf16le").toString("base64"),
            ],
            { ...options, env: { ...process.env, CODEXLY_PROJECT_OPEN_ICON_PATHS: input } },
          )
        : platform === "darwin"
          ? await execFileAsync(
              "/usr/bin/osascript",
              ["-l", "JavaScript", "-e", script, input],
              options,
            )
          : await execFileAsync("/usr/bin/python3", ["-I", "-c", script, input], options);
    const result = JSON.parse(stdout) as Record<string, unknown>;
    return new Map(
      Object.entries(result).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && entry[1].length <= 32_768 && iconPattern.test(entry[1]),
      ),
    );
  } catch {
    // 读取图标失败时能力列表仍可用于打开应用。
    return new Map();
  }
}
