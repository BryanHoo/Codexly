use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use serde::Serialize;
use tokio::process::Command;

use super::path_guard::WorkspaceError;

#[cfg(any(target_os = "linux", target_os = "windows", test))]
mod catalog;
mod icons;

#[cfg(test)]
#[path = "open/tests.rs"]
mod cross_platform_tests;

#[cfg(all(test, target_os = "windows"))]
#[path = "open/windows_launch_tests.rs"]
mod windows_launch_tests;

#[cfg(test)]
mod completion_tests {
    use super::should_wait_for_exit;

    #[test]
    fn windows_explorer_should_not_wait_for_exit_status() {
        assert!(!should_wait_for_exit("windows", "system-default"));
        assert!(!should_wait_for_exit("windows", "explorer"));
        assert!(should_wait_for_exit("windows", "windows-terminal"));
        assert!(should_wait_for_exit("windows", "visual-studio-code"));
        assert!(should_wait_for_exit("macos", "system-default"));
    }

    #[test]
    fn interactive_command_prompt_should_not_wait_for_exit() {
        assert!(!should_wait_for_exit("windows", "command-prompt"));
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct OpenApp {
    pub id: &'static str,
    pub kind: &'static str,
    pub name: &'static str,
}

pub struct DetectedOpenApp {
    app: OpenApp,
    path: Option<PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAppCapability {
    #[serde(flatten)]
    app: OpenApp,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_data_url: Option<String>,
}

impl OpenAppCapability {
    pub fn id(&self) -> &'static str {
        self.app.id
    }

    pub fn is_file_manager(&self) -> bool {
        self.app.kind == "file-manager"
    }
}
pub async fn platform_apps() -> (&'static str, Vec<OpenAppCapability>) {
    let (platform, detected) = detect_platform_apps();
    let paths: BTreeMap<_, _> = detected
        .iter()
        .filter_map(|entry| Some((entry.app.id, entry.path.as_ref()?.to_str()?.to_owned())))
        .collect();
    let icons = icons::load(platform, paths).await;
    let apps = detected
        .into_iter()
        .map(|entry| OpenAppCapability {
            app: entry.app,
            icon_data_url: icons.get(entry.app.id).cloned(),
        })
        .collect();
    (platform, apps)
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy)]
struct MacApp {
    app: OpenApp,
    bundle_path: &'static str,
    open_name: &'static str,
}

#[cfg(target_os = "macos")]
const MAC_APPS: [MacApp; 9] = [
    MacApp {
        app: OpenApp {
            id: "finder",
            kind: "file-manager",
            name: "Finder",
        },
        bundle_path: "/System/Library/CoreServices/Finder.app",
        open_name: "Finder",
    },
    MacApp {
        app: OpenApp {
            id: "terminal",
            kind: "terminal",
            name: "Terminal",
        },
        bundle_path: "/System/Applications/Utilities/Terminal.app",
        open_name: "Terminal",
    },
    MacApp {
        app: OpenApp {
            id: "ghostty",
            kind: "terminal",
            name: "Ghostty",
        },
        bundle_path: "/Applications/Ghostty.app",
        open_name: "Ghostty",
    },
    MacApp {
        app: OpenApp {
            id: "iterm2",
            kind: "terminal",
            name: "iTerm2",
        },
        bundle_path: "/Applications/iTerm.app",
        open_name: "iTerm",
    },
    MacApp {
        app: OpenApp {
            id: "visual-studio-code",
            kind: "editor",
            name: "Visual Studio Code",
        },
        bundle_path: "/Applications/Visual Studio Code.app",
        open_name: "Visual Studio Code",
    },
    MacApp {
        app: OpenApp {
            id: "zed",
            kind: "editor",
            name: "Zed",
        },
        bundle_path: "/Applications/Zed.app",
        open_name: "Zed",
    },
    MacApp {
        app: OpenApp {
            id: "windsurf",
            kind: "editor",
            name: "Windsurf",
        },
        bundle_path: "/Applications/Windsurf.app",
        open_name: "Windsurf",
    },
    MacApp {
        app: OpenApp {
            id: "xcode",
            kind: "editor",
            name: "Xcode",
        },
        bundle_path: "/Applications/Xcode.app",
        open_name: "Xcode",
    },
    MacApp {
        app: OpenApp {
            id: "android-studio",
            kind: "editor",
            name: "Android Studio",
        },
        bundle_path: "/Applications/Android Studio.app",
        open_name: "Android Studio",
    },
];

#[cfg(target_os = "macos")]
fn detect_platform_apps() -> (&'static str, Vec<DetectedOpenApp>) {
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    (
        "darwin",
        macos_apps_for_paths(home.as_deref(), Path::exists),
    )
}

#[cfg(target_os = "linux")]
fn detect_platform_apps() -> (&'static str, Vec<DetectedOpenApp>) {
    ("linux", catalog::installed_apps("linux"))
}

#[cfg(target_os = "windows")]
fn detect_platform_apps() -> (&'static str, Vec<DetectedOpenApp>) {
    ("win32", catalog::installed_apps("windows"))
}

#[cfg(target_os = "macos")]
fn macos_apps_for_paths(
    home: Option<&Path>,
    exists: impl Fn(&Path) -> bool,
) -> Vec<DetectedOpenApp> {
    let mut apps = vec![DetectedOpenApp {
        app: OpenApp {
            id: "system-default",
            kind: "system-default",
            name: "默认应用",
        },
        path: None,
    }];
    apps.extend(MAC_APPS.into_iter().filter_map(|candidate| {
        let global = Path::new(candidate.bundle_path);
        // 记录探测到的实际包路径，用户应用目录中的安装也能读取图标。
        let path = if exists(global) {
            global.to_path_buf()
        } else {
            let user = home?.join("Applications").join(global.file_name()?);
            exists(&user).then_some(user)?
        };
        Some(DetectedOpenApp {
            app: candidate.app,
            path: Some(path),
        })
    }));
    apps
}

pub async fn open_path(app_id: &str, path: &Path) -> Result<(), WorkspaceError> {
    let metadata = tokio::fs::metadata(path).await?;
    // 资源管理器和 xdg-open 接收文件时可能直接启动关联程序，只交付所在目录。
    let path = if matches!(app_id, "explorer" | "file-manager") && metadata.is_file() {
        path.parent().ok_or(WorkspaceError::InvalidPath)?
    } else {
        path
    };
    #[cfg(target_os = "macos")]
    let mut command = platform_command(app_id, path, metadata.is_dir())?;
    #[cfg(not(target_os = "macos"))]
    let mut command = platform_command(app_id, path)?;
    command.env_remove("CODEXLY_LAN_PASSWORD");
    if !should_wait_for_exit(std::env::consts::OS, app_id) {
        // Brokers and interactive shells finish this request when the process is created.
        command.spawn()?;
        return Ok(());
    }
    let status = command.status().await?;
    status
        .success()
        .then_some(())
        .ok_or(WorkspaceError::InvalidPath)
}

fn should_wait_for_exit(platform: &str, app_id: &str) -> bool {
    platform != "windows" || !matches!(app_id, "system-default" | "explorer" | "command-prompt")
}

#[cfg(target_os = "macos")]
fn platform_command(
    app_id: &str,
    path: &Path,
    is_directory: bool,
) -> Result<Command, WorkspaceError> {
    let mut command = Command::new("open");
    match app_id {
        "system-default" => {}
        // -R 选中文件；目录（含改名后的回退目录）应直接在 Finder 内打开。
        "finder" if !is_directory => {
            command.arg("-R");
        }
        _ => {
            let app = MAC_APPS
                .iter()
                .find(|candidate| candidate.app.id == app_id)
                .ok_or(WorkspaceError::InvalidPath)?;
            command.args(["-a", app.open_name]);
        }
    }
    command.arg(path);
    Ok(command)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use std::collections::HashSet;

    use super::macos_apps_for_paths;

    #[test]
    fn macos_apps_should_only_include_installed_development_tools() {
        let installed = HashSet::from([
            "/Applications/Zed.app",
            "/Applications/Ghostty.app",
            "/Applications/iTerm.app",
        ]);
        let apps = macos_apps_for_paths(None, |path| {
            path.to_str().is_some_and(|path| installed.contains(path))
        });
        let ids: Vec<_> = apps.iter().map(|entry| entry.app.id).collect();

        assert!(ids.contains(&"zed"));
        assert!(ids.contains(&"ghostty"));
        assert!(ids.contains(&"iterm2"));
        assert!(!ids.contains(&"visual-studio-code"));
    }
}

#[cfg(target_os = "linux")]
fn platform_command(app_id: &str, path: &Path) -> Result<Command, WorkspaceError> {
    let program = catalog::launch_program("linux", app_id).ok_or(WorkspaceError::InvalidPath)?;
    let mut command = Command::new(program);
    match app_id {
        "terminal" | "ghostty" => {
            // 终端继承目标目录，避免把目录误解析为待执行命令。
            command.current_dir(path);
        }
        "gnome-terminal" | "xfce-terminal" => {
            command.arg("--working-directory").arg(path);
        }
        "konsole" => {
            command.arg("--workdir").arg(path);
        }
        _ => {
            command.arg(path);
        }
    }
    Ok(command)
}

#[cfg(target_os = "windows")]
fn platform_command(app_id: &str, path: &Path) -> Result<Command, WorkspaceError> {
    let program = catalog::launch_program("windows", app_id).ok_or(WorkspaceError::InvalidPath)?;
    let mut command = Command::new(program);
    match app_id {
        "windows-terminal" => {
            command.arg("-d").arg(dunce::simplified(path));
        }
        "command-prompt" => {
            const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
            let directory = if path.is_dir() {
                path
            } else {
                path.parent().ok_or(WorkspaceError::InvalidPath)?
            };
            // CMD 使用独立交互控制台，并要求本地工作目录采用普通盘符路径。
            command
                .creation_flags(CREATE_NEW_CONSOLE)
                .args(["/D", "/K"])
                .current_dir(dunce::simplified(directory));
        }
        _ => {
            command.arg(dunce::simplified(path));
        }
    }
    Ok(command)
}

#[cfg(all(test, target_os = "linux"))]
mod linux_tests {
    use std::{ffi::OsStr, path::Path};

    use super::platform_command;

    #[test]
    fn linux_terminals_should_use_their_working_directory_arguments() {
        let path = Path::new("/tmp/project");

        for (app_id, option) in [
            ("gnome-terminal", "--working-directory"),
            ("konsole", "--workdir"),
            ("xfce-terminal", "--working-directory"),
        ] {
            let command = platform_command(app_id, path).expect("terminal command should build");
            let args: Vec<_> = command.as_std().get_args().collect();
            assert_eq!(args, [OsStr::new(option), path.as_os_str()]);
        }
    }

    #[test]
    fn generic_linux_terminal_should_inherit_the_requested_directory() {
        let path = Path::new("/tmp/project");
        let command = platform_command("terminal", path).expect("terminal command should build");

        assert_eq!(command.as_std().get_current_dir(), Some(path));
        assert_eq!(command.as_std().get_args().count(), 0);
    }
}

#[cfg(all(test, target_os = "windows"))]
mod windows_tests {
    use std::{ffi::OsStr, fs, path::Path};

    use super::{catalog::executable_in_directory, platform_command};

    #[test]
    fn windows_terminal_should_use_starting_directory_argument() {
        let path = Path::new(r"\\?\C:\workspace\project");
        let expected = OsStr::new(r"C:\workspace\project");
        let command =
            platform_command("windows-terminal", path).expect("terminal command should build");
        let args: Vec<_> = command.as_std().get_args().collect();

        assert_eq!(args, [OsStr::new("-d"), expected]);
        let editor = platform_command("visual-studio-code", path).unwrap();
        assert_eq!(editor.as_std().get_args().collect::<Vec<_>>(), [expected]);
    }

    #[test]
    fn windows_executable_detection_should_find_cmd_shims() {
        let directory = std::env::temp_dir().join(format!(
            "codeagent-open-command-test-{}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).expect("test directory should be created");
        let shim = directory.join("code.cmd");
        fs::write(&shim, "@echo off\r\n").expect("cmd shim should be created");

        assert_eq!(executable_in_directory(&directory, "code"), Some(shim));

        fs::remove_dir_all(directory).expect("test directory should be removed");
    }
}
