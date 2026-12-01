import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { extname, join } from "node:path";
import { agentPathDirectories } from "./agent-environment.js";
export interface AgentCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}
/** 不运行 --version 或登录命令；仅检查可信 PATH 和标准用户安装目录的可执行文件。 */
export async function findAgentExecutable(
  name: string,
  environment = process.env,
): Promise<string | undefined> {
  const windows = process.platform === "win32";
  const extensions =
    windows && !extname(name) ? (environment["PATHEXT"] ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const directory of agentPathDirectories(environment))
    for (const extension of extensions) {
      const path = join(directory, name + extension.toLowerCase());
      try {
        if (!(await stat(path)).isFile()) continue;
        await access(path, windows ? constants.F_OK : constants.X_OK);
        // 保留全局入口的文件名，解析 fnm 等工具生成的临时目录链接以便重启后复用。
        return join(
          await realpath(directory).catch(() => directory),
          name + extension.toLowerCase(),
        );
      } catch {
        /* 下一个候选，不把目录存在误报为已安装。 */
      }
    }
}
