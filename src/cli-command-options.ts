export interface ParsedCommandOptions {
  allowedHosts?: string[];
  lan?: boolean;
  allowExternalFiles?: boolean;
  noOpen?: boolean;
  now?: boolean;
  lanPassword?: string;
  port?: number;
  sessionTtl?: string;
  workspaceRoots?: string[];
}

export const CLI_HELP = `Usage: codexly [command] [options]

Commands:
  autostart Manage Web startup after user login (enable/status/logs/restart/disable/repair).
  start    Start the ACP-powered Web server and open the browser.
  doctor   Check Node.js, ACP agents and the local database.
  version  Print the installed Codexly version.

Start options:
  --no-open                  Do not open the browser.
  --port <port>              Start from the specified TCP port. Defaults to 3210.
                             Automatically increases the port when it is occupied.
  --lan                      Listen on all network interfaces for trusted LAN access.
                             This disables automatic browser opening.
  --allow-external-files     Let paired LAN clients read and edit files outside projects.
                             Requires --lan and conflicts with --workspace.
  --lan-password <password>  Use a custom LAN access password instead of a random one.
                             Requires 16-128 characters with uppercase, lowercase, and number. Requires --lan.
  --allowed-host <domain>    Allow an exact reverse proxy domain. May be repeated.
  --session-ttl <duration>   Set the fixed LAN session lifetime using ms, s, m, h, or d.
                             Sessions do not expire when omitted. Requires --lan.
  --workspace <path>         Restrict project selection to an absolute workspace root.
                             May be repeated for multiple roots.

Global options:
  -h, --help                 Display all commands, options, and usage details.
  -V, --version              Print the installed Codexly version.

Examples:
  codexly
  codexly start --port 4567
  codexly start --lan --lan-password 'Strong-Lan_Pass9!'
  codexly start --allowed-host code.example.com
  codexly start --lan --session-ttl 12h
  codexly start --workspace /workspace
  codexly doctor
  codexly --version

Running codexly without a command is equivalent to codexly start.
Run codexly <command> --help for command-specific options.
`;

export const CLI_COMMAND_HELP: Readonly<Record<string, string>> = {
  start: `Usage: codexly start [options]

Start the ACP-powered Web server and open the browser.

Options:
  --no-open                  Do not open the browser.
  --port <port>              Start from this TCP port (default: 3210); skip occupied ports.
  --lan                      Listen on all interfaces; do not open the browser.
  --allow-external-files     Let paired LAN clients read and edit files outside projects.
                             Requires --lan and conflicts with --workspace.
  --lan-password <password>  Set a 16-128 character LAN password (requires --lan).
  --allowed-host <domain>    Allow an exact reverse proxy domain; may be repeated.
  --session-ttl <duration>   Set the LAN session lifetime in ms, s, m, h, or d (requires --lan).
  --workspace <path>         Restrict projects to this absolute root; may be repeated.
  -h, --help                 Display help for start.
`,
  doctor: `Usage: codexly doctor [options]

Check Node.js, ACP agents and the local database.

Options:
  -h, --help                 Display help for doctor.
`,
  version: `Usage: codexly version

Print the installed Codexly version. You can also run codexly --version.
`,
};

export function parseCommandOptions(
  args: readonly string[],
  valueOptions: ReadonlySet<string>,
  flagOptions: ReadonlySet<string> = new Set(),
): ParsedCommandOptions {
  const parsed: ParsedCommandOptions = {};
  const seen = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (!option || (!valueOptions.has(option) && !flagOptions.has(option))) {
      throw new Error(`未知选项: ${option ?? "<empty>"}`);
    }
    const repeatable = option === "--allowed-host" || option === "--workspace";
    if (seen.has(option) && !repeatable) {
      throw new Error(`选项重复: ${option}`);
    }
    seen.add(option);
    if (flagOptions.has(option)) {
      if (option === "--lan") {
        parsed.lan = true;
      } else if (option === "--allow-external-files") {
        parsed.allowExternalFiles = true;
      } else if (option === "--no-open") {
        parsed.noOpen = true;
      } else if (option === "--now") {
        parsed.now = true;
      }
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`选项缺少值: ${option}`);
    }

    if (option === "--lan-password") {
      parsed.lanPassword = value;
    } else if (option === "--allowed-host") {
      parsed.allowedHosts = [...(parsed.allowedHosts ?? []), value];
    } else if (option === "--workspace") {
      parsed.workspaceRoots = [...(parsed.workspaceRoots ?? []), value];
    } else if (option === "--port") {
      if (!/^\d+$/u.test(value)) {
        throw new Error("--port 必须是 1 到 65535 之间的整数");
      }
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error("--port 必须是 1 到 65535 之间的整数");
      }
      parsed.port = port;
    } else if (option === "--session-ttl") {
      parsed.sessionTtl = value;
    }
    index += 1;
  }

  return parsed;
}

export function applyStartEnvironmentDefaults(
  options: ParsedCommandOptions,
  environment: NodeJS.ProcessEnv,
): ParsedCommandOptions {
  const environmentArgs: string[] = [];
  const append = (option: string, value: string | undefined): void => {
    if (value !== undefined && value.trim() !== "") environmentArgs.push(option, value.trim());
  };

  append("--lan-password", environment["CODEXLY_LAN_PASSWORD"]);
  append("--port", environment["CODEXLY_PORT"]);
  append("--session-ttl", environment["CODEXLY_SESSION_TTL"]);
  append("--workspace", environment["CODEXLY_WORKSPACE"]);
  for (const host of environment["CODEXLY_ALLOWED_HOSTS"]?.split(",") ?? []) {
    append("--allowed-host", host);
  }

  const defaults = parseCommandOptions(
    environmentArgs,
    new Set(["--allowed-host", "--lan-password", "--port", "--session-ttl", "--workspace"]),
  );
  const start = { ...defaults, ...options };
  validateExternalFiles(start);
  return start;
}

export function validateExternalFiles(options: ParsedCommandOptions): void {
  if (!options.allowExternalFiles) return;
  if (!options.lan) throw new Error("--allow-external-files 只能与 --lan 一起使用");
  if (options.workspaceRoots?.length)
    throw new Error("--allow-external-files 不能与 --workspace 或 CODEXLY_WORKSPACE 同时使用");
}

// 普通启动与自启动登记共用同一组参数，保证两种入口的校验与新增选项一致。
export const START_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--allowed-host",
  "--lan-password",
  "--port",
  "--session-ttl",
  "--workspace",
]);

export function parseStartOptions(
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): ParsedCommandOptions {
  return applyStartEnvironmentDefaults(
    parseCommandOptions(
      args,
      START_VALUE_OPTIONS,
      new Set(["--lan", "--allow-external-files", "--no-open"]),
    ),
    environment,
  );
}
