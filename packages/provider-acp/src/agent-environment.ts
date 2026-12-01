import { spawn } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";

const SHELL_TIMEOUT_MS = 3_000;
const SHELL_OUTPUT_LIMIT = 64 * 1024;
const PATH_START = "\x1e";
const PATH_END = "\x1f";
const resolvedPaths = new WeakMap<NodeJS.ProcessEnv, Promise<string>>();

function probeShellPath(shell: string, flags: string, home: string, env: NodeJS.ProcessEnv) {
  return new Promise<string | undefined>((resolve) => {
    const child = spawn(shell, [flags, "printf '\\036%s\\037' \"$PATH\""], {
      cwd: home,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    // 初始化脚本可能打印提示、等待输入或留下子进程。限制输出和耗时，只接收标记内的 PATH。
    const stop = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // 进程组可能已在超时前退出。
        }
      }
      child.stdout.destroy();
      finish();
    };
    const timer = setTimeout(stop, SHELL_TIMEOUT_MS);
    function finish(path?: string) {
      clearTimeout(timer);
      resolve(path);
    }
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output.length > SHELL_OUTPUT_LIMIT) stop();
    });
    child.once("error", () => {
      finish();
    });
    child.once("close", (code) => {
      const start = output.lastIndexOf(PATH_START);
      const end = output.indexOf(PATH_END, start + 1);
      finish(
        code === 0 && start >= 0 && end > start + 1 ? output.slice(start + 1, end) : undefined,
      );
    });
  });
}

function loginShell(environment: NodeJS.ProcessEnv): string {
  const configured = environment["SHELL"];
  if (configured && isAbsolute(configured)) return configured;
  // Linux 服务和桌面启动器有时不传 SHELL，使用当前账号在系统中登记的 Shell。
  try {
    const { shell } = userInfo();
    if (shell && isAbsolute(shell)) return shell;
  } catch {
    // 容器可能没有当前 UID 对应的账号记录。
  }
  return process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
}

export function agentPathDirectories(
  environment: NodeJS.ProcessEnv,
  ...shellPaths: (string | undefined)[]
): string[] {
  const windows = process.platform === "win32";
  const home = (windows ? environment["USERPROFILE"] : environment["HOME"]) ?? homedir();
  const inheritedPath = windows
    ? (environment["PATH"] ??
      Object.entries(environment).find(([key]) => key.toUpperCase() === "PATH")?.[1])
    : environment["PATH"];
  const paths = [inheritedPath, ...shellPaths].flatMap((value) => value?.split(delimiter) ?? []);
  // 即使 Shell 被禁用，仍能通过包管理器配置和默认安装目录找到全局入口。
  const roots = [
    [environment["PNPM_HOME"], ""],
    [environment["VOLTA_HOME"] ?? join(home, ".volta"), "bin"],
    [environment["BUN_INSTALL"] ?? join(home, ".bun"), "bin"],
    [environment["UV_TOOL_BIN_DIR"], ""],
    [environment["NPM_CONFIG_PREFIX"] ?? environment["npm_config_prefix"], windows ? "" : "bin"],
  ] as const;
  for (const [root, suffix] of roots) {
    if (root) paths.push(join(root, suffix));
  }
  paths.push(join(home, ".opencode", "bin"));
  if (windows) {
    const roaming = environment["APPDATA"] ?? join(home, "AppData", "Roaming");
    const local = environment["LOCALAPPDATA"] ?? join(home, "AppData", "Local");
    paths.push(join(roaming, "npm"), join(local, "pnpm"), join(local, "agy", "bin"));
    if (environment["ProgramFiles"]) paths.push(join(environment["ProgramFiles"], "nodejs"));
  } else {
    paths.push(join(home, ".local", "bin"), join(home, ".npm-global", "bin"));
    const dataHome = environment["XDG_DATA_HOME"] ?? join(home, ".local", "share");
    paths.push(join(dataHome, "pnpm"));
    if (process.platform === "darwin") {
      paths.push(join(home, "Library", "pnpm"), "/opt/homebrew/bin");
    } else {
      paths.push("/home/linuxbrew/.linuxbrew/bin");
    }
    paths.push("/usr/local/bin", "/usr/bin", "/bin");
  }
  // 排除空项和相对路径，避免把项目工作目录内的命令认作用户的全局安装。
  return [...new Set(paths.filter((path) => isAbsolute(path) && !path.includes(delimiter)))];
}

async function resolveAgentPath(environment: NodeJS.ProcessEnv): Promise<string> {
  const shellPaths: (string | undefined)[] = [];
  if (process.platform === "darwin" || process.platform === "linux") {
    const home = environment["HOME"] ?? homedir();
    const shell = loginShell(environment);
    shellPaths.push(await probeShellPath(shell, "-ilc", home, environment));
    // Bash 登录模式优先读取 .bash_profile，用户可能只在 .bashrc 初始化版本管理器。
    if (basename(shell) === "bash") {
      shellPaths.push(await probeShellPath(shell, "-ic", home, environment));
    }
  }
  return agentPathDirectories(environment, ...shellPaths).join(delimiter);
}

/** 共用同一宿主环境的调用复用 Shell 探测。只缓存 PATH，保留各调用的配置及凭据。 */
export async function resolveAgentEnvironment(environment: NodeJS.ProcessEnv) {
  let path = resolvedPaths.get(environment);
  if (!path) {
    path = resolveAgentPath(environment);
    resolvedPaths.set(environment, path);
  }
  return { ...environment, PATH: await path };
}

export function refreshAgentPath(environment: NodeJS.ProcessEnv) {
  resolvedPaths.delete(environment);
}
