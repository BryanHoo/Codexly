use std::ffi::OsString;

#[cfg(windows)]
pub(crate) fn resolve_runtime_path() -> Option<OsString> {
    use std::{env, path::PathBuf};

    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
    };

    let mut directories = Vec::new();
    extend_path(&mut directories, env::var_os("PATH"));
    let machine = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment")
        .ok()
        .and_then(|key| key.get_value::<OsString, _>("Path").ok());
    let user = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Environment")
        .ok()
        .and_then(|key| key.get_value::<OsString, _>("Path").ok());
    extend_path(&mut directories, machine.and_then(expand_registry_value));
    extend_path(&mut directories, user.and_then(expand_registry_value));

    // GUI 进程可能早于 Node 安装启动，补充默认目录保证 npm shim 能立即找到 node.exe。
    for (variable, suffix) in [
        ("APPDATA", "npm"),
        ("ProgramFiles", "nodejs"),
        ("ProgramFiles(x86)", "nodejs"),
        ("LOCALAPPDATA", "Programs/nodejs"),
    ] {
        if let Some(root) = env::var_os(variable) {
            directories.push(PathBuf::from(root).join(suffix));
        }
    }
    env::join_paths(directories).ok()
}

#[cfg(windows)]
fn extend_path(directories: &mut Vec<std::path::PathBuf>, value: Option<OsString>) {
    if let Some(value) = value {
        directories.extend(std::env::split_paths(&value));
    }
}

#[cfg(windows)]
fn expand_registry_value(value: OsString) -> Option<OsString> {
    windows_process_platform::expand_environment_strings(&value)
}

#[cfg(not(windows))]
pub(crate) fn resolve_runtime_path() -> Option<OsString> {
    None
}
