#![cfg(unix)]
use serde_json::json;
use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Command};

fn script(path: &Path, text: &str) {
    fs::write(path, format!("#!/bin/sh\n{text}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn registration_restores_previous_config_and_keeps_credentials_private() {
    // 只让子进程看见隔离的系统命令，绝不接触开发机或 runner 的登录服务。
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let prefix = home.join("Node & 100% $user");
    let bin = prefix.join("bin");
    let modules = prefix.join("lib/node_modules");
    let app = modules.join("@bryanhu/codexly");
    let dist = app.join("dist");
    let os = if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    let name = format!("@bryanhu/codexly-acp-host-{os}-{arch}");
    let host = app.join("node_modules").join(&name);
    for dir in [&dist, &host, &bin] {
        fs::create_dir_all(dir).unwrap();
    }
    let version = serde_json::from_str::<serde_json::Value>(include_str!("../../../package.json"))
        .unwrap()["version"]
        .clone();
    fs::write(
        app.join("package.json"),
        json!({"name":"@bryanhu/codexly","version":version,"optionalDependencies":{&name:version}})
            .to_string(),
    )
    .unwrap();
    fs::write(
        host.join("package.json"),
        json!({"name":name,"version":version,"os":[os],"cpu":[arch],"libc":["glibc"]}).to_string(),
    )
    .unwrap();
    script(&host.join("acp-host"), "echo codexly-acp-host/1");
    fs::write(dist.join("cli.js"), "").unwrap();
    let exe = dist.join(format!("codexly-web-server-{os}-{arch}"));
    fs::copy(env!("CARGO_BIN_EXE_codexly-web-server"), &exe).unwrap();
    script(&bin.join("node"), "exit 1");
    script(&bin.join("id"), "echo 1000");
    script(
        &bin.join("npm"),
        r#"[ "$*" = 'root --global' ] && echo "$MODULES""#,
    );
    script(&bin.join("loginctl"), "echo no");
    for cmd in ["systemctl", "launchctl"] {
        script(
            &bin.join(cmd),
            r#"
case "$*" in
  *is-enabled*) echo enabled;;
  "print "*"/io.codexly.web") exit 1;;
  "enable "*|"--user enable "*) if test -e "$HOME/fail"; then /bin/rm "$HOME/fail"; exit 1; fi;;
esac
exit 0"#,
        );
    }
    let run = |args: &[&str], ok: bool| {
        let out = Command::new(&exe)
            .env("HOME", home)
            .env("XDG_CONFIG_HOME", home)
            .env("PATH", &bin)
            .env("MODULES", &modules)
            .env_remove("CODEXLY_LAN_PASSWORD")
            .env_remove("CODEXLY_SESSION_TTL")
            .env_remove("CODEXLY_PORT")
            .env_remove("CODEXLY_WORKSPACE")
            .env_remove("CODEXLY_ALLOWED_HOSTS")
            .args([
                "--cli",
                bin.join("node").to_str().unwrap(),
                "v24.0.0",
                "autostart",
            ])
            .args(args)
            .output()
            .unwrap();
        assert_eq!(
            out.status.success(),
            ok,
            "{args:?} {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    };
    run(&["enable", "--lan", "--port", "41230"], true);
    let password = run(&["credentials"], true);
    assert!(password.trim().len() >= 16);
    let file = home.join(if os == "darwin" {
        "Library/LaunchAgents/io.codexly.web.plist"
    } else {
        "systemd/user/codexly-web.service"
    });
    let registration = fs::read_to_string(&file).unwrap();
    assert!(registration.contains("codexly-web-server-"));
    assert!(!registration.contains("cli.js") && !registration.contains(password.trim()));
    assert!(registration.contains(if os == "darwin" {
        "&amp;"
    } else {
        "100%% $$user"
    }));
    run(&["enable", "--lan", "--port", "41231"], true);
    fs::write(home.join("fail"), "").unwrap();
    run(&["enable", "--port", "41232"], false);
    assert!(run(&["status"], true).contains("41231"));
    assert_eq!(fs::read_to_string(&file).unwrap(), registration);
    run(&["repair"], true);
    run(&["disable"], true);
    assert!(!file.exists());
    assert_eq!(run(&["credentials"], true), password);
}
