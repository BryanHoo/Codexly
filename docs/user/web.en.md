# Web and mobile guide

[User guide](README.md) · [All docs](../README.md) · [简体中文](web.md) · [Desktop installation](./installation.en.md)

Web and desktop use the same background service, tasks, and agents on the computer that holds your projects. Supported browsers are Chrome / Chromium 116+, Firefox 124+, and Safari 17.4+.

## Requirements and startup

**From desktop**, go to **Settings → Web access** and turn on **Start web server**. Open the local address in a browser. The desktop package includes the web interface and runtime, so serving the site needs no separate Node.js installation. The server is off by default. The app remembers your choice. Moving the app to the tray keeps it running. Stopping this server or quitting the app disconnects its browsers. Other servers and submitted tasks continue. Update the bundled site through desktop.

**From the command line**, the npm package requires Node.js >=24.0.0 on the host. Phones and tablets only need a browser.

Starting with 0.69.1, the npm installation includes the Rust Web server and installs the matching ACP host by default. Supported hosts are macOS (Apple Silicon and Intel), Windows x64, and Linux (glibc, x64 and arm64). The bundled runtime requires no separate Rust toolchain. If the host package is missing, reinstall with optional dependencies enabled.

Try without a global installation:

```bash
npx --package @bryanhu/codexly@latest codexly start
```

The default URL is `http://127.0.0.1:3210`. Use the address printed in the terminal if that port is busy. Follow [agent setup](getting-started.en.md) on first use.

Web and desktop automatically start or reuse one local background service. Keep the terminal open for browser access. Pressing `Ctrl+C` closes this Web endpoint. Submitted tasks and scheduled runs continue on the host. To interrupt a task, use the stop control in the conversation.

For regular use:

```bash
npm install --global @bryanhu/codexly@latest
codexly
```

`codexly` means `codexly start`. Use `codexly start --no-open` to suppress browser opening.

## Mobile and LAN access

1. Open **Settings → Web access** on desktop or in the host computer's browser. On desktop, start the web server first. The **local address** works on this computer without pairing. The **LAN address** requires pairing even on the host computer.
2. Under **LAN access**, choose **Set key and enable LAN**. Enter 16–128 characters with uppercase and lowercase English letters and a number, or choose **Generate**. Copy or record the key before choosing **Save and enable LAN**. You can replace a forgotten key. Saved keys cannot be displayed.
3. On another device on the same trusted network, open the **LAN address** and enter the key. On a phone, `127.0.0.1` refers to the phone itself. Refresh the addresses after switching networks. Keep the host awake, allow the port through its firewall, and check for guest Wi-Fi or client isolation.
4. Paired devices can use the workbench and sign out of their own session under **Settings → LAN access**. Changing the key, turning LAN off, or restarting the web server requires all devices to pair again. If just the background service exits while idle, valid sessions resume on wake.

LAN traffic uses unencrypted HTTP. Use trusted networks only. Keep the service off the public internet and never forward the unpaired local port.

Point your reverse proxy at the **LAN port that requires pairing**. Both desktop and CLI servers accept valid hostnames on this port without an allowlist. Configure HTTPS and access controls on the proxy, preserve the browser's `Host` (including any non-default port) and `Origin` headers, and enable WebSocket upgrades. Clients still need to pair and cannot manage Web access through the proxy.

If the local address works on a Mac but another device cannot reach the pairing screen, check for a firewall prompt on the Mac. Verify the app or service in the prompt before allowing incoming connections on a trusted network. You can also review individual services in [Firewall options](https://support.apple.com/guide/mac-help/mh34041/mac).

You can also enable LAN access directly from the terminal.

```bash
npx --package @bryanhu/codexly@latest codexly start --lan
```

With `--lan`, the requested port serves LAN clients. A separate local address is printed for unpaired access and no browser opens automatically. Random pairing codes change at restart. You can reuse a fixed password by supplying it again. With plain `codexly start`, the requested port is local and enabling LAN opens a second port.

**Which settings are saved?** Desktop and the local browser it serves manage the same settings. Plain CLI servers remember the LAN switch, key, and file permission separately by requested port and workspace. Changes made in a browser for explicit `--lan`, login services, or CLI servers that had to switch ports apply to the current run only. Restarting restores the launch options.

### Files outside the project

Desktop and local Web can open ordinary files accessible to the host account. By default, paired devices can only access files in the project or temporary task directory. Under **Settings → Web access → LAN access** on the host, turn on **Allow access to files outside the workspace** to let **all paired devices** read, download, and edit files available to the host account, including personal documents. Turning this off immediately restores the limit. Connections reopen and pairing is preserved.

This switch controls Codexly file access. Each agent independently controls its own full access, commands, and approvals. Project trees, Git operations, deletion, renaming, protected application data, and launching applications on the host retain their existing restrictions. An explicit workspace limit cannot be expanded here.

You can also start with `codexly start --lan --allow-external-files`. This flag conflicts with `--workspace` and `CODEXLY_WORKSPACE`. For login startup, use `codexly autostart enable --lan --allow-external-files --now` and register again without the flag to revoke access.

Chat links resolve `../` from the task's working directory. If a file is missing, use **Copy path** in the error message to check the location on the host computer, or right-click the link to open its containing folder. If the file exists only in the agent's remote environment, ask the agent to save it in the project and share a new link.

Setting `--workspace` or `CODEXLY_WORKSPACE` limits file links to the current project or temporary working directory.

## Common options

After global installation, use these with `codexly start`. For temporary use, prefix the command with `npx --package @bryanhu/codexly@latest`.

| Option                        | Purpose                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `--port <port>`               | Starting port; occupied ports are skipped                                                 |
| `--no-open`                   | Suppress browser opening                                                                  |
| `--lan`                       | Enable trusted LAN access                                                                 |
| `--lan-password <password>`   | Fixed 16–128 character password with uppercase, lowercase, and numbers; requires `--lan`  |
| `--session-ttl <duration>`    | Fixed session lifetime, e.g. `12h`; omitted sessions last until restart; requires `--lan` |
| `--allow-external-files`      | Allow paired devices to read and edit files outside the workspace. Requires `--lan`       |
| `--workspace <absolute-path>` | Restrict project roots; repeatable                                                        |
| `--allowed-host <domain>`     | Add an exact domain to the local allowlist. Repeatable. Ignored with `--lan`.             |

Without `--lan`, `--allowed-host` or the comma-separated `CODEXLY_ALLOWED_HOSTS` environment variable extends the local Host allowlist. The local port still allows access without pairing and no longer offers Web access management. With `--lan`, Codexly ignores both settings and the separate local port still accepts only loopback hosts.

Quote shell-special characters in passwords. Run `codexly start --help` for complete help.

Multiple instances skip occupied ports. The launch directory does not determine application storage. Temporary tasks default to the user's home directory or the first explicit `--workspace` root.

## Start after login

Requires a stable global npm installation; temporary `npx` installations cannot register startup. Supported systems are macOS, Windows, and Ubuntu with a systemd user manager.

```bash
codexly autostart enable
codexly autostart status
```

Local and LAN startup keep the browser closed. Enable LAN startup and start immediately:

```bash
codexly autostart enable --lan --now
codexly autostart credentials
```

Use `status` for actual URLs and `credentials` to reveal the saved password explicitly.

```bash
codexly autostart logs
codexly autostart restart
codexly autostart disable
codexly autostart repair --now
```

Repeated `enable` updates the same login entry. Without `--now`, changes apply on restart or next login. Use `repair --now` after moving Node.js or the global package directory; disable startup before uninstalling. Shell profiles are not loaded, so temporary shell API keys and proxy variables are not automatically inherited. See [startup details](web-autostart.md). Desktop uses **Settings → General → Launch at login** instead.

## Try the Beta

Run the following command on the host with Node.js 24+. To connect from a phone or tablet, append `--lan` and open the LAN address shown in the terminal.

```bash
npx --package @bryanhu/codexly@beta codexly start
```

Stable installations and in-app updates use the `latest` channel.

## Updates and uninstall

After upgrading from 0.53.0 or earlier, check your agent connections in **Settings → ACP**. When upgrading from a version earlier than 0.57.2, recreate any legacy non-ACP schedules you still need under **Scheduled tasks** in the sidebar footer. [Scheduled work guide](usage.en.md#scheduled-work)

Click the sidebar version when an update appears to read notes and install it, or check **Settings → About**. Manual checks query again, preferring the official registry and falling back to a mirror; mirrors may lag. Global installations can also update with:

```bash
npm install --global @bryanhu/codexly@latest
```

An older release installed into a system directory with `sudo npm install --global` may need one manual elevated upgrade. Later built-in updates request elevation when needed. Save file edits before updating and follow restart or reconnection prompts.

To uninstall:

```bash
codexly autostart disable
npm uninstall --global @bryanhu/codexly
```

Skip the first command if startup was never configured. Uninstalling preserves projects and `~/.codexly`, which may still be used by desktop.

## Troubleshooting

If update checks or agent connections fail while using a proxy, check the settings on the Web host. When using CodeFree O, add `127.0.0.1` to the proxy bypass list or the existing `NO_PROXY` variable. [Proxy troubleshooting (中文)](./faq.md#开启系统代理后为什么更新或智能体连接仍然失败)

If an existing Codex task opens as read-only in the 0.67.1 web app, update Codexly on the host to 0.67.2 or later, restart the web server, and reopen the original task. [Update instructions](#updates-and-uninstall)

The server keeps the terminal quiet by default. In a desktop or mobile browser, use **Settings → About** to download a diagnostic ZIP. Its `application.json` includes the Codexly version, browser information, recent errors, and server diagnostics.

Logs are held in memory. Export them soon after a problem. The host buffer clears when the background process exits, and the browser buffer clears on refresh. Server logs retain at most 2 MiB / 2,000 entries; browser errors retain at most 100 entries. Downloads are bound to the current paired session, can be claimed once, and expire after five minutes. Export again after expiration or failure. See [FAQ & diagnostics (中文)](./faq.md#怎样反馈问题) for contents and log locations.

Check terminal errors, the actual URL and port, Node.js version, and network first:

```bash
codexly --version
codexly doctor
codexly start --help
```

`doctor` checks Node.js, handshakes with enabled ACP agents, and checks SQLite.
