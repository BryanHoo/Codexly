# Installation, Updates, and Uninstall

1. Download the release artifact for your platform from [Releases](https://github.com/BryanHoo/Codexly/releases).
2. Follow the platform-specific steps below to install and launch CodeAgent.
3. Open **Settings → ACP** to install or configure an agent, then add a project. The installer includes the ACP host. [First task](../../docs/user/getting-started.en.md)

This guide covers desktop installation. For computer and mobile browsers, see [Web and mobile](../../docs/user/web.en.md).

Older macOS releases and Windows or Ubuntu packages may display source or security warnings. Follow the instructions for your platform below. Supported platforms are:

| Platform             | Architecture                | Package                        |
| -------------------- | --------------------------- | ------------------------------ |
| Windows 10/11        | x86_64                      | NSIS installer, portable ZIP   |
| Ubuntu 24.04+        | x86_64                      | DEB, AppImage                  |
| macOS 14.5+ (Modern) | Apple Silicon, Intel x86_64 | app, DMG                       |

## Install, Permissions, and Uninstall

Download only from this repository's [Releases](https://github.com/BryanHoo/Codexly/releases). If your system displays a source or security warning, confirm the download source first. Keep system-wide security checks enabled.

### Windows 10/11

Windows offers an NSIS installer and a portable ZIP. Choose the installer for automatic updates, run the downloaded `setup.exe`, and follow the prompts. Uninstall it through Windows Settings > Apps. To update a portable build, close the app and replace the complete extracted directory with the new version.

For the portable build, rename the ZIP to `CodeAgent.zip` and open PowerShell in the download directory. Unblock the archive before extracting it completely; keep `CodeAgent.exe`, its sibling `acp-host.exe`, and the `runtime` directory together:

```powershell
Unblock-File -Path ".\CodeAgent.zip"
Expand-Archive -Path ".\CodeAgent.zip" -DestinationPath ".\CodeAgent"
Start-Process -FilePath ".\CodeAgent\CodeAgent.exe"
```

`Unblock-File` removes only this file's download marker. If SmartScreen still blocks it, verify the app name and download source in the system prompt, then select **More info > Run anyway**. Do not disable SmartScreen globally.

To uninstall the portable build, close the app and delete the complete extracted directory:

```powershell
Stop-Process -Name "CodeAgent" -Force -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force ".\CodeAgent"
```

To also remove settings, attachments, and caches, run the following commands. This cannot be undone:

```powershell
Remove-Item -Recurse -Force "$env:APPDATA\com.codexly.desktop" -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\com.codexly.desktop" -ErrorAction SilentlyContinue
```

### Ubuntu 24.04+

The DEB package is recommended. After downloading it, rename the file to `CodeAgent.deb`:

```bash
chmod 0644 "./CodeAgent.deb"
sudo apt install "./CodeAgent.deb"
codexly
```

Uninstall the DEB package with:

```bash
sudo apt purge code-agent
```

For the AppImage, rename the file to `CodeAgent.AppImage`, install FUSE 2, and grant execute permission:

```bash
sudo apt update
sudo apt install libfuse2t64
chmod +x "./CodeAgent.AppImage"
"./CodeAgent.AppImage"
```

If FUSE cannot be installed, use extract-and-run mode:

```bash
"./CodeAgent.AppImage" --appimage-extract-and-run
```

An AppImage does not need installation. To uninstall it, close the app and delete the file:

```bash
pkill -x codexly
rm -f "./CodeAgent.AppImage"
```

To also remove settings, attachments, and caches from their default locations, run the following commands. This cannot be undone. If `XDG_DATA_HOME` or `XDG_CACHE_HOME` is customized, remove `com.codexly.desktop` from those directories instead:

```bash
rm -rf "$HOME/.local/share/com.codexly.desktop"
rm -rf "$HOME/.cache/com.codexly.desktop"
```

### macOS

Choose the Apple Silicon or Intel package for macOS 14.5+. See [build support](./macos-build-profiles.md). After downloading it, rename the file to `CodeAgent.dmg`:

```bash
hdiutil attach "./CodeAgent.dmg"
sudo ditto "/Volumes/CodeAgent/CodeAgent.app" "/Applications/CodeAgent.app"
hdiutil detach "/Volumes/CodeAgent"
open "/Applications/CodeAgent.app"
```

New packages do not require removing the quarantine marker. For an older package blocked by Gatekeeper, verify its source and choose Open Anyway in System Settings > Privacy & Security, or upgrade to a new release. If the mounted volume is not named `CodeAgent`, replace `/Volumes/CodeAgent` with the volume name shown in Finder.

Uninstall the app with:

```bash
pkill -x codexly
sudo rm -rf "/Applications/CodeAgent.app"
```

To also remove settings, attachments, and caches, run the following commands. This cannot be undone:

```bash
rm -rf "$HOME/Library/Application Support/com.codexly.desktop"
rm -rf "$HOME/Library/Caches/com.codexly.desktop"
```

## Application data and complete removal

The system-directory cleanup above removes desktop logs, caches, and legacy data. Projects, tasks, attachments, and history projections live in the current user's `~/.codexly` (`%USERPROFILE%\.codexly` on Windows), shared with Web on the same host. Uninstalling does not delete it.

Delete that directory manually only if you intend to clear data for all local CodeAgent clients, after quitting desktop, stopping every Web server, and making a backup. Project folders and each ACP agent's native configuration and session directories (such as Codex, Claude, CodeFree O, or OpenCode) are separate and are not removed with it. See [FAQ (中文)](../../docs/user/faq.md) for backup and data locations.

## Updates

On Windows, when upgrading from the previous brand, uninstall the old app in Windows Settings and keep its app data, then install CodeAgent. On macOS, install CodeAgent from the DMG, then move the old app to the Trash. If you used launch at login on either platform, enable it again in the new app.

Starting with 0.44.1, the Windows installer stops leftover agent runtimes in the current installation directory before updating or uninstalling, preventing file locks from blocking installation. Save your work and finish running tasks before updating. If an older version stalls during an in-app update, quit the app, download the new installer from official Releases, and run it again.

Installed builds check for updates through the app. Portable Windows builds require manual replacement. Legacy macOS builds and their update channel are discontinued. Upgrade to macOS 14.5+ and install the current package manually; the local data directory is unchanged.

An updater signature verifies the update artifact; it is separate from operating-system code signing and macOS notarization. Download only from [official Releases](https://github.com/BryanHoo/Codexly/releases).

[Back to README](../README.en.md) · [中文](./installation.md)
