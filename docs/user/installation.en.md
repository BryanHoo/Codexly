# Installation, Updates, and Uninstall

1. Download the release artifact for your platform from [Releases](https://github.com/BryanHoo/Codexly/releases).
2. Follow the platform-specific steps below to install and launch Codexly.
3. Open **Settings → ACP** to install or configure an agent, then add a project. The installer includes the ACP host. [First task](./getting-started.en.md)

This guide covers desktop installation. For computer and mobile browsers, see [Web and mobile](./web.en.md).

Older macOS releases and Windows or Ubuntu packages may display source or security warnings. Follow the instructions for your platform below. Supported platforms are:

| Platform             | Architecture                | Package                      |
| -------------------- | --------------------------- | ---------------------------- |
| Windows 10/11        | x86_64                      | NSIS installer, portable ZIP |
| Ubuntu 24.04+        | x86_64                      | DEB, AppImage                |
| macOS 14.5+ (Modern) | Apple Silicon, Intel x86_64 | app, DMG                     |

## Install, Permissions, and Uninstall

Download only from this repository's [Releases](https://github.com/BryanHoo/Codexly/releases). If your system displays a source or security warning, confirm the download source first. Keep system-wide security checks enabled.

### Windows 10/11

Windows offers an NSIS installer and a portable ZIP. Choose the installer for automatic updates, run the downloaded `setup.exe`, and follow the prompts. Uninstall it through Windows Settings > Apps. To update a portable build, close the app and replace the complete extracted directory with the new version.

For the portable build, rename the ZIP to `Codexly.zip` and open PowerShell in the download directory. Unblock the archive before extracting it completely; keep `codexly.exe`, its sibling `acp-host.exe`, and the `runtime` directory together:

```powershell
Unblock-File -Path ".\Codexly.zip"
Expand-Archive -Path ".\Codexly.zip" -DestinationPath ".\Codexly"
Start-Process -FilePath ".\Codexly\codexly.exe"
```

`Unblock-File` removes only this file's download marker. If SmartScreen still blocks it, verify the app name and download source in the system prompt, then select **More info > Run anyway**. Do not disable SmartScreen globally.

To uninstall the portable build, close the app and delete the complete extracted directory:

```powershell
Stop-Process -Name "codexly" -Force -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force ".\Codexly"
```

To also remove settings, attachments, and caches, run the following commands. This cannot be undone:

```powershell
Remove-Item -Recurse -Force "$env:APPDATA\com.codexly.desktop" -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\com.codexly.desktop" -ErrorAction SilentlyContinue
```

### Ubuntu 24.04+

The DEB package is recommended. After downloading it, rename the file to `Codexly.deb`:

```bash
chmod 0644 "./Codexly.deb"
sudo apt install "./Codexly.deb"
codexly
```

Uninstall the DEB package with:

```bash
sudo apt purge codexly
```

For the AppImage, rename the file to `Codexly.AppImage`, install FUSE 2, and grant execute permission:

```bash
sudo apt update
sudo apt install libfuse2t64
chmod +x "./Codexly.AppImage"
"./Codexly.AppImage"
```

If FUSE cannot be installed, use extract-and-run mode:

```bash
"./Codexly.AppImage" --appimage-extract-and-run
```

An AppImage does not need installation. To uninstall it, close the app and delete the file:

```bash
pkill -x codexly
rm -f "./Codexly.AppImage"
```

To also remove settings, attachments, and caches from their default locations, run the following commands. This cannot be undone. If `XDG_DATA_HOME` or `XDG_CACHE_HOME` is customized, remove `com.codexly.desktop` from those directories instead:

```bash
rm -rf "$HOME/.local/share/com.codexly.desktop"
rm -rf "$HOME/.cache/com.codexly.desktop"
```

### macOS

Choose the Apple Silicon or Intel package for macOS 14.5+. After downloading it, rename the file to `Codexly.dmg`:

```bash
hdiutil attach "./Codexly.dmg"
sudo ditto "/Volumes/Codexly/Codexly.app" "/Applications/Codexly.app"
hdiutil detach "/Volumes/Codexly"
open "/Applications/Codexly.app"
```

New packages do not require removing the quarantine marker. For an older package blocked by Gatekeeper, verify its source and choose Open Anyway in System Settings > Privacy & Security, or upgrade to a new release. If the mounted volume is not named `Codexly`, replace `/Volumes/Codexly` with the volume name shown in Finder.

Uninstall the app with:

```bash
pkill -x codexly
sudo rm -rf "/Applications/Codexly.app"
```

To also remove settings, attachments, and caches, run the following commands. This cannot be undone:

```bash
rm -rf "$HOME/Library/Application Support/com.codexly.desktop"
rm -rf "$HOME/Library/Caches/com.codexly.desktop"
```

## Application data and complete removal

The system-directory cleanup above removes desktop logs, caches, and legacy data. Projects, tasks, attachments, and history projections live in the current user's `~/.codexly` (`%USERPROFILE%\.codexly` on Windows), shared with Web on the same host. Uninstalling does not delete it.

Delete that directory manually only if you intend to clear data for all local Codexly clients, after quitting desktop, stopping every Web server, and making a backup. Project folders and each ACP agent's native configuration and session directories (such as Codex, Claude, or CodeFree O) are separate and are not removed with it. See [FAQ (中文)](./faq.md) for backup and data locations.

## Updates

On Windows, when upgrading from CodeAgent, uninstall the old app in Windows Settings and keep its app data, then install Codexly. On macOS, install Codexly from the DMG, then move the old app to the Trash. If you used launch at login on either platform, enable it again in the new app.

The Windows installer stops leftover agent runtimes in the current installation directory when updating or uninstalling. Starting with 0.69.3, the installer waits for Codexly to exit before stopping those runtimes. If the installer says it cannot replace `codexly.exe`, save your work, finish running tasks, quit Codexly completely, and click **Retry**. If an older version stalls during an in-app update, quit the app, download the new installer from official Releases, and run it again.

Check for new versions under **Settings → About → Software updates**. On builds that support in-app installation, choose **Update on restart**, **Check and notify**, or **Check manually** under **Automatic updates**. The first option downloads updates in the background while you work. When the download finishes, select **Restart and install** to apply it. Quitting normally does not install the update.

For builds maintained through an external installer or system package manager, open the download link in **About**. For portable Windows builds, quit the app and replace the complete extracted directory, including the app, ACP host, and `runtime`. If you use a legacy macOS build, upgrade to macOS 14.5+ and install the current package manually.

An updater signature verifies the update artifact; it is separate from operating-system code signing and macOS notarization. Download only from [official Releases](https://github.com/BryanHoo/Codexly/releases).

If update checks or agent connections fail while using a proxy, check the proxy settings on the computer running the desktop app. When using CodeFree O, add `127.0.0.1` to the proxy bypass list or the existing `NO_PROXY` variable. [Proxy troubleshooting (中文)](./faq.md#开启系统代理后为什么更新或智能体连接仍然失败)

[Product overview](../../README.en.md) · [中文](./installation.md)
