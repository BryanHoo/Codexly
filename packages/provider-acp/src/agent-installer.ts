import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { AcpAgentInstallError, selectRegistryOrder } from "@codexly/core";
import { findAgentExecutable, type AgentCommand } from "./agent-executable.js";
import {
  ACP_NODE_NOT_FOUND,
  ACP_NPM_NOT_FOUND,
  type AcpAgentInstallationStage,
} from "@codexly/protocol";
import { extractAgentZip } from "./agent-zip.js";
import { npmDownloadObserver, reportNpmDownload } from "./npm-download-progress.js";
import { CODEX_ACP_PACKAGE, resolveCodexManifest } from "./managed-codex-runtime.js";
const execute = promisify(execFile);
// codex-acp 的依赖范围允许补丁版本漂移，随适配器一起验证并固定实际运行的 CLI。
const codexCliVersion = "0.179.0";
const INSTALL_TIMEOUT_MS = 300_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const DOWNLOAD_BASE_TIMEOUT_MS = 30 * 60_000;
const DOWNLOAD_MAX_TIMEOUT_MS = 120 * 60_000;

interface Spec {
  args?: string[];
  env?: Record<string, string>;
}
interface Binary extends Spec {
  archive: string;
  cmd: string;
  sha256?: string;
  sha512?: string;
}
export interface RegistryAgent {
  id: string;
  name: string;
  version: string;
  distribution: {
    npx?: Spec & { package: string; archive?: Blob };
    uvx?: Spec & { package: string };
    binary?: Record<string, Binary>;
  };
}
export function agentBinaryTarget(): string {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const os = process.platform === "win32" ? "windows" : process.platform;
  const musl =
    process.platform === "linux" &&
    !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header
      .glibcVersionRuntime;
  return `${os}-${arch}${musl ? "-musl" : ""}`;
}
/** 安装到尚未登记的独立修订目录，由目录记录原子发布。 */
export async function installRegistryAgent(
  agent: RegistryAgent,
  destination: string,
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  report?: (progress: AcpAgentInstallationStage) => void,
): Promise<AgentCommand> {
  const run = (
    command: string,
    args: string[],
    timeout = INSTALL_TIMEOUT_MS,
    killSignal: NodeJS.Signals = "SIGTERM",
  ) =>
    execute(command, args, {
      ...(signal ? { signal } : {}),
      env: environment,
      timeout,
      killSignal,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
  let phase = "创建 Agent 安装目录失败";
  let created = false;
  try {
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await mkdir(destination, { mode: 0o700 });
    created = true;
    phase = "检查安装依赖和安装包配置失败";
    let result: AgentCommand;
    const npm = agent.distribution.npx;
    if (npm) {
      if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+@[0-9][a-zA-Z0-9.+-]*$/.test(npm.package))
        throw new AcpAgentInstallError("目录 npm 包必须固定版本");
      const [nodePath, executable] = await Promise.all([
        findAgentExecutable("node", environment),
        findAgentExecutable("npm", environment),
      ]);
      if (!nodePath) throw new AcpAgentInstallError(ACP_NODE_NOT_FOUND);
      if (!executable) throw new AcpAgentInstallError(ACP_NPM_NOT_FOUND);
      // fnm 等版本管理器的 PATH 可能指向临时链接，持久化真实 Node 路径供重启后使用。
      const node = await realpath(nodePath);
      // Windows 的 npm.cmd 不是可直接 spawn 的程序，使用 Node 运行 npm CLI，始终关闭 shell。
      const cli =
        process.platform === "win32"
          ? join(dirname(executable), "node_modules", "npm", "bin", "npm-cli.js")
          : await realpath(executable);
      report?.({ stage: "installing" });
      const separator = npm.package.lastIndexOf("@");
      const name = npm.package.slice(0, separator);
      const version = npm.package.slice(separator + 1);
      const scope = name.startsWith("@") ? name.split("/")[0] : undefined;
      phase = "连接 npm 安装源失败";
      const deadline = performance.now() + INSTALL_TIMEOUT_MS;
      // 按目标版本测速，避免只因镜像可达就选中尚未同步该版本的源。
      const registries = await selectRegistryOrder(
        signal,
        npm.archive ? undefined : `/${name.replace("/", "%2f")}/${version}`,
      );
      const archive = join(destination, "agent.tgz");
      const observer = join(destination, "npm-download-progress.cjs");
      for (const [index, registry] of registries.entries()) {
        signal?.throwIfAborted();
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) throw new AcpAgentInstallError(`npm 安装 ${npm.package} 超时`);
        // 两个源共用总时限。首个 npm 进程最多用掉剩余预算的一半，请求级超时无法限制整个进程。
        const attemptsLeft = registries.length - index;
        const timeout = Math.max(1, Math.floor(remaining / attemptsLeft));
        try {
          // npm 子进程无法访问宿主的虚拟文件。切源会清空暂存目录，每次尝试都重新写入。
          if (npm.archive)
            await writeFile(archive, new Uint8Array(await npm.archive.arrayBuffer()), {
              flag: "wx",
              mode: 0o600,
            });
          if (report) {
            report({ stage: "installing" });
            await writeFile(observer, npmDownloadObserver, { flag: "wx", mode: 0o600 });
          }
          const running = run(
            node,
            [
              ...(report ? ["--require", observer] : []),
              cli,
              "install",
              `--registry=${registry}`,
              ...(scope ? [`--${scope}:registry=${registry}`] : []),
              "--fetch-retries=0",
              "--fetch-timeout=30000",
              "--prefix",
              destination,
              "--no-audit",
              "--no-fund",
              "--omit=dev",
              "--",
              npm.archive ? archive : npm.package,
              ...(name === CODEX_ACP_PACKAGE ? [`@openai/codex@${codexCliVersion}`] : []),
            ],
            timeout,
            // 到点直接结束 npm，避免进程继续处理或忽略 SIGTERM，耗掉下一次尝试的预算。
            "SIGKILL",
          );
          if (report && running.child.stdout) reportNpmDownload(running.child.stdout, report);
          await running;
          break;
        } catch (error) {
          signal?.throwIfAborted();
          if (performance.now() >= deadline)
            throw new AcpAgentInstallError(`npm 安装 ${npm.package} 超时`, { cause: error });
          if (attemptsLeft === 1) {
            // 对外只提供 npm 错误码，原始 stderr 可能含私有路径、代理或凭据。
            const stderr = (error as { stderr?: string }).stderr;
            const code = stderr?.match(/^npm (?:error|ERR!) code ([A-Z0-9_-]{1,32})\s*$/m)?.[1];
            throw AcpAgentInstallError.from(
              code ? Object.assign(new Error("npm error", { cause: error }), { code }) : error,
              `npm 安装 ${npm.package} 失败（已尝试官方源和国内镜像）`,
            );
          }
          // 首次 npm 安装可能已写入锁文件或部分依赖，切源前清空本次修订，保留 npm 缓存。
          phase = "清理 npm 安装文件失败";
          // Windows 的 npm 安装脚本退出后，原生依赖目录的句柄可能稍晚释放。
          await rm(destination, {
            recursive: true,
            force: true,
            maxRetries: process.platform === "win32" ? 12 : 3,
          });
          created = false;
          await mkdir(destination, { mode: 0o700 });
          created = true;
        }
      }
      phase = "读取已安装的 npm 包信息失败";
      if (npm.archive) await rm(archive, { force: true });
      if (report) await rm(observer, { force: true });
      const manifest = JSON.parse(
        await readFile(join(destination, "node_modules", name, "package.json"), "utf8"),
      ) as { version?: string; bin?: string | Record<string, string> };
      if (manifest.version !== agent.version)
        throw new AcpAgentInstallError("Agent 安装包与内置版本不一致");
      const entry =
        typeof manifest.bin === "string" ? manifest.bin : Object.values(manifest.bin ?? {})[0];
      if (!entry || isAbsolute(entry) || entry.split(/[\\/]/).includes(".."))
        throw new AcpAgentInstallError("Agent 缺少有效的可执行入口");
      const installedEntry = join(destination, "node_modules", name, entry);
      if (!(await stat(installedEntry)).isFile())
        throw new AcpAgentInstallError("Agent 安装包缺少可执行入口");
      if (name === CODEX_ACP_PACKAGE) {
        // 按适配器的解析路径核验，避免新适配器另装嵌套依赖后误用未验证的 CLI。
        const cli = resolveCodexManifest(installedEntry, "@openai/codex");
        const installed = JSON.parse(await readFile(cli, "utf8")) as { version?: string };
        if (installed.version !== codexCliVersion)
          throw new AcpAgentInstallError("Codex CLI 与内置版本不一致");
      }
      // npm 包的原生入口直接启动，脚本入口复用宿主解析出的 Node。
      const native = /\.exe$/i.test(entry);
      result = {
        command: native ? installedEntry : node,
        args: native ? (npm.args ?? []) : [installedEntry, ...(npm.args ?? [])],
        ...(npm.env ? { env: npm.env } : {}),
      };
    } else if (agent.distribution.uvx) {
      const spec = agent.distribution.uvx;
      const uv = await findAgentExecutable("uv", environment);
      if (!uv) throw new AcpAgentInstallError("请安装 uv 后重试，或配置已有 Agent 命令");
      const pinned = spec.package.replace(/@([0-9][^@]*)$/, "==$1");
      if (!/^[a-zA-Z0-9._-]+==[0-9][a-zA-Z0-9.+-]*$/.test(pinned))
        throw new AcpAgentInstallError("目录 Python 包必须固定版本");
      const packageName = pinned.split("==")[0] ?? "";
      // uv 缓存负责虚拟环境和并发，不搬迁带有绝对 shebang 的 Python 环境。
      report?.({ stage: "installing" });
      phase = "uv 安装 Python 包失败";
      const probe = await run(uv, [
        "tool",
        "run",
        "--from",
        pinned,
        "--",
        "python3",
        "-c",
        `import importlib.metadata as m; print(next(e.name for e in m.distribution(${JSON.stringify(packageName)}).entry_points if e.group == 'console_scripts'))`,
      ]);
      const bin = probe.stdout.trim();
      if (!/^[a-zA-Z0-9._-]+$/.test(bin))
        throw new AcpAgentInstallError("Agent 没有有效的 Python 命令入口");
      result = {
        command: uv,
        args: ["tool", "run", "--from", pinned, "--", bin, ...(spec.args ?? [])],
        ...(spec.env ? { env: spec.env } : {}),
      };
    } else {
      const spec = agent.distribution.binary?.[agentBinaryTarget()];
      if (!spec)
        throw new AcpAgentInstallError("此 Agent 没有当前系统的安装包，请配置本机 ACP 命令");
      phase = "安装包下载地址无效";
      const url = new URL(spec.archive);
      if (url.protocol !== "https:") throw new AcpAgentInstallError("Agent 下载地址必须使用 HTTPS");
      const command = resolve(destination, spec.cmd);
      const entry = relative(destination, command);
      if (entry.startsWith("..") || isAbsolute(entry))
        throw new AcpAgentInstallError("Agent 入口超出安装目录");
      phase = "解压或写入安装包失败";
      const zip = /\.zip$/i.test(url.pathname);
      const tar = /\.(tar\.gz|tgz|tar\.bz2|tbz2)$/i.test(url.pathname);
      const archive = zip || tar ? join(destination, "download.archive") : command;
      if (!zip && !tar) await mkdir(dirname(command), { recursive: true });
      await downloadAgentArchive(url, archive, spec, signal, report);
      if (zip) {
        report?.({ stage: "extracting" });
        await extractAgentZip(archive, destination, signal);
        await rm(archive);
      } else if (tar) {
        report?.({ stage: "extracting" });
        const { stdout } = await run("tar", ["-tf", archive]);
        if (
          stdout
            .split(/\r?\n/)
            .filter(Boolean)
            .some(
              (p) =>
                isAbsolute(p) ||
                p.includes("\\") ||
                p.split("/").includes("..") ||
                /^[A-Za-z]:/.test(p),
            )
        )
          throw new AcpAgentInstallError("Agent 压缩包包含无效路径");
        const verbose = await run("tar", ["-tvf", archive]);
        if (
          verbose.stdout
            .split(/\r?\n/)
            .filter(Boolean)
            .some((line) => !/^[-d]/.test(line))
        )
          throw new AcpAgentInstallError("Agent 压缩包包含链接或特殊文件");
        await run("tar", ["-xf", archive, "-C", destination]);
        await rm(archive);
      }
      phase = "检查安装包的 ACP 可执行入口失败";
      if (!(await stat(command)).isFile())
        throw new AcpAgentInstallError("安装包缺少 ACP 可执行入口");
      phase = "设置 ACP 文件执行权限失败";
      await chmod(command, 0o700);
      result = {
        command,
        args: spec.args ?? [],
        ...(spec.env ? { env: spec.env } : {}),
      };
    }
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    // 仅清理本次创建的修订，并保留原始安装错误。
    if (created)
      await rm(destination, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    throw AcpAgentInstallError.from(error, phase);
  }
}

async function downloadAgentArchive(
  url: URL,
  archive: string,
  { sha256, sha512 }: Pick<Binary, "sha256" | "sha512">,
  signal: AbortSignal | undefined,
  report: ((progress: AcpAgentInstallationStage) => void) | undefined,
): Promise<void> {
  report?.({ stage: "downloading", received: 0 });
  const timeout = new AbortController();
  const transferSignal = signal ? AbortSignal.any([timeout.signal, signal]) : timeout.signal;
  let deadline: NodeJS.Timeout | undefined;
  const abortDownload = () => {
    timeout.abort(new AcpAgentInstallError("Agent 安装包下载超时"));
  };
  const idleTimer = setTimeout(abortDownload, DOWNLOAD_IDLE_TIMEOUT_MS).unref();
  // Antigravity 官方发布清单提供 SHA-512，其他目录条目沿用各自的 SHA-256。
  const digest = createHash(sha512 ? "sha512" : "sha256");
  const checksum = sha512 ?? sha256;
  try {
    const response = await fetch(url, { signal: transferSignal });
    idleTimer.refresh();
    if (!response.ok)
      throw new AcpAgentInstallError(`Agent 安装包下载失败（HTTP ${String(response.status)}）`);
    if (!response.body) throw new AcpAgentInstallError("服务器未返回安装包内容");
    let size = 0;
    let lastReport = 0;
    // 限制实际写入字节数，兼容大型原生运行时及不提供长度的下载响应。
    const limit = 512 * 1024 * 1024;
    const length = Number(response.headers.get("content-length"));
    // Fetch 会解码压缩响应，只有原始字节数与响应头一致时才可使用该总量。
    const lengthKnown =
      !response.headers.has("content-encoding") &&
      Number.isSafeInteger(length) &&
      length > 0 &&
      length <= limit;
    // 大型原生包按 48 KiB/s 预留传输时间，最长两小时。停滞仍由独立计时器中止。
    const budget = lengthKnown ? Math.ceil((length * 1000) / (48 * 1024)) : 0;
    deadline = setTimeout(
      abortDownload,
      Math.min(DOWNLOAD_MAX_TIMEOUT_MS, Math.max(DOWNLOAD_BASE_TIMEOUT_MS, budget)),
    ).unref();
    const downloading = () =>
      report?.({
        stage: "downloading",
        received: size,
        ...(lengthKnown && size <= length ? { total: length } : {}),
      });
    downloading();
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > limit) {
            callback(new AcpAgentInstallError("Agent 安装包超过大小限制"));
            return;
          }
          idleTimer.refresh();
          digest.update(chunk);
          const now = Date.now();
          if (now - lastReport >= 200) {
            lastReport = now;
            downloading();
          }
          callback(null, chunk);
        },
      }),
      createWriteStream(archive, { flags: "wx", mode: 0o600 }),
      { signal: transferSignal },
    );
  } catch (error) {
    throw AcpAgentInstallError.from(
      transferSignal.aborted ? transferSignal.reason : error,
      "下载安装包失败",
    );
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(deadline);
  }
  if (checksum) report?.({ stage: "verifying" });
  if (checksum && digest.digest("hex") !== checksum.toLowerCase())
    throw new AcpAgentInstallError("Agent 安装包校验失败");
}
