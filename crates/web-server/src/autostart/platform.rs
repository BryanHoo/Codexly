use super::*;
use std::process::Stdio;
use tokio::process::Command;

const UNIT: &str = "codexly-web.service";
async fn exec(program: &str, args: &[&str]) -> Result<(bool, String)> {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let output = timeout(
        Duration::from_secs(15),
        cmd.args(args)
            .env_remove("CODEXLY_LAN_PASSWORD")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await??;
    Ok((
        output.status.success(),
        String::from_utf8_lossy(&output.stdout).trim().into(),
    ))
}
async fn checked(program: &str, args: &[&str]) -> Result<String> {
    let (ok, text) = exec(program, args).await?;
    if !ok {
        return Err(format!("系统服务命令失败 ({program})").into());
    }
    Ok(text)
}
fn xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
fn unit_arg(s: &str) -> String {
    format!(
        "\"{}\"",
        s.replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('%', "%%")
            .replace('$', "$$")
    )
}

impl Paths {
    pub async fn new(home: &Path) -> Result<Self> {
        let config = env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| home.join(".config"));
        let (root, file, id) = if cfg!(target_os = "macos") {
            (
                home.join("Library/Application Support/Codexly/autostart"),
                home.join("Library/LaunchAgents/io.codexly.web.plist"),
                format!("gui/{}", checked("/usr/bin/id", &["-u"]).await?),
            )
        } else if cfg!(windows) {
            let root = env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .unwrap_or_else(|| home.join("AppData/Local"))
                .join("Codexly/autostart");
            let sid = checked(
                "powershell.exe",
                &[
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
                ],
            )
            .await?;
            if !sid.starts_with("S-1-") || !sid[2..].chars().all(|c| c.is_ascii_digit() || c == '-')
            {
                return Err("用户 SID 无效".into());
            }
            (root.clone(), root.join("task.xml"), sid)
        } else {
            (
                config.join("codexly/autostart"),
                config.join("systemd/user").join(UNIT),
                String::new(),
            )
        };
        Ok(Self { root, file, id })
    }

    fn label(&self) -> String {
        format!("{}/io.codexly.web", self.id)
    }
    fn task(&self) -> String {
        format!("Codexly Web {}", self.id)
    }
    pub async fn windows_state(&self) -> Result<Value> {
        let script = format!(
            r#"$ErrorActionPreference='Stop';$s=New-Object -ComObject Schedule.Service;$s.Connect();try{{$t=$s.GetFolder('\').GetTask('{}');@{{enabled=$t.Enabled;state=[int]$t.State;lastResult=$t.LastTaskResult}}|ConvertTo-Json -Compress}}catch{{$e=$_.Exception;while($e.InnerException){{$e=$e.InnerException}};if($e.HResult -in -2147024894,-2147216625){{'null'}}else{{throw}}}}"#,
            self.task()
        );
        Ok(serde_json::from_str(
            &checked(
                "powershell.exe",
                &["-NoProfile", "-NonInteractive", "-Command", &script],
            )
            .await?,
        )?)
    }

    pub async fn enabled(&self) -> Result<bool> {
        if cfg!(windows) {
            return Ok(self.windows_state().await?["enabled"] == true);
        }
        if !self.file.try_exists()? {
            return Ok(false);
        }
        if cfg!(target_os = "macos") {
            let text = checked("launchctl", &["print-disabled", &self.id]).await?;
            return Ok(!text.lines().any(|l| {
                l.contains("\"io.codexly.web\"") && (l.contains("true") || l.contains("disabled"))
            }));
        }
        let (ok, state) = exec("systemctl", &["--user", "is-enabled", UNIT]).await?;
        if !ok && state.is_empty() {
            return Err("无法查询 systemd 用户服务".into());
        }
        Ok(ok && state == "enabled")
    }

    pub async fn render(&self, config: &mut Value) -> Result<Vec<u8>> {
        let exe = env::current_exe()?;
        let program = exe.to_str().ok_or("程序路径无效")?;
        let path = self.root.join("config.json");
        let path = path.to_str().ok_or("配置路径无效")?;
        let home = config["home"].as_str().ok_or("用户目录无效")?;
        if [program, path, home]
            .iter()
            .any(|s| s.chars().any(char::is_control))
        {
            return Err("启动路径包含控制字符".into());
        }
        let args = [program, "autostart", "run", "--config", path];
        if cfg!(target_os = "macos") {
            checked("launchctl", &["print", &self.id]).await?;
            let arguments = args
                .iter()
                .map(|s| format!("<string>{}</string>", xml(s)))
                .collect::<String>();
            return Ok(format!(
                include_str!("agent.plist"),
                arguments = arguments,
                home = xml(home)
            )
            .into_bytes());
        }
        if cfg!(windows) {
            let login = exe.with_file_name("codexly-web-server-login-win32-x64.exe");
            if !login.is_file() {
                return Err("缺少 Windows 登录启动程序，请重新安装全局包".into());
            }
            let task = format!(
                include_str!("task.xml"),
                program = xml(login.to_str().ok_or("登录程序路径无效")?),
                home = xml(home),
                config = xml(path),
                sid = self.id
            );
            return Ok("\u{feff}"
                .encode_utf16()
                .chain(task.encode_utf16())
                .flat_map(u16::to_le_bytes)
                .collect());
        }
        let uid = checked("id", &["-u"]).await?;
        let target = match checked(
            "loginctl",
            &["show-user", &uid, "--property=Linger", "--value"],
        )
        .await?
        .as_str()
        {
            "no" => "default.target",
            "yes"
                if exec(
                    "systemctl",
                    &["--user", "is-active", "graphical-session.target"],
                )
                .await?
                .0 =>
            {
                "graphical-session.target"
            }
            _ => return Err("无法保证仅登录后启动，请检查 linger 或桌面会话".into()),
        };
        let part = if target == "default.target" {
            ""
        } else {
            "PartOf=graphical-session.target\n"
        };
        let arguments = args.map(unit_arg).join(" ");
        let home = home
            .replace('\\', "\\\\")
            .replace('%', "%%")
            .replace(' ', "\\x20");
        config["linuxTarget"] = json!(target);
        Ok(format!(
            include_str!("unit.service"),
            arguments = arguments,
            home = home,
            target = target,
            part = part
        )
        .into_bytes())
    }

    pub async fn secure(&self) -> Result<()> {
        if cfg!(windows) {
            checked(
                "icacls.exe",
                &[
                    self.root.to_str().ok_or("路径无效")?,
                    "/inheritance:r",
                    "/grant:r",
                    &format!("*{}:(OI)(CI)F", self.id),
                ],
            )
            .await?;
        }
        Ok(())
    }

    pub async fn install(&self, bytes: &[u8], enable: bool) -> Result<()> {
        if cfg!(target_os = "linux") && self.file.exists() {
            checked("systemctl", &["--user", "disable", UNIT]).await?;
        }
        fs::create_dir_all(self.file.parent().ok_or("登记路径无效")?)?;
        write(&self.file, bytes)?;
        if cfg!(target_os = "macos") {
            checked(
                "launchctl",
                &[if enable { "enable" } else { "disable" }, &self.label()],
            )
            .await?;
        } else if cfg!(windows) {
            checked(
                "schtasks.exe",
                &[
                    "/Create",
                    "/TN",
                    &self.task(),
                    "/XML",
                    self.file.to_str().ok_or("登记路径无效")?,
                    "/F",
                ],
            )
            .await?;
            if !enable {
                checked(
                    "schtasks.exe",
                    &["/Change", "/TN", &self.task(), "/Disable"],
                )
                .await?;
            }
        } else {
            checked("systemctl", &["--user", "daemon-reload"]).await?;
            if enable {
                checked("systemctl", &["--user", "enable", UNIT]).await?;
            }
        }
        Ok(())
    }

    pub async fn service(&self, restart: bool) -> Result<()> {
        if cfg!(target_os = "macos") {
            let label = self.label();
            if exec("launchctl", &["print", &label]).await?.0 {
                checked("launchctl", &["bootout", &label]).await?;
                timeout(Duration::from_secs(25), async {
                    while exec("launchctl", &["print", &label]).await?.0 {
                        sleep(Duration::from_millis(100)).await
                    }
                    Ok::<_, Box<dyn std::error::Error>>(())
                })
                .await??;
            }
            if restart {
                checked(
                    "launchctl",
                    &["bootstrap", &self.id, self.file.to_str().ok_or("路径无效")?],
                )
                .await?;
            }
        } else if cfg!(windows) {
            let state = self.windows_state().await?;
            if matches!(state["state"].as_u64(), Some(2 | 4)) {
                checked("schtasks.exe", &["/End", "/TN", &self.task()]).await?;
            }
            if restart {
                checked("schtasks.exe", &["/Run", "/TN", &self.task()]).await?;
            } else if !state.is_null() {
                checked("schtasks.exe", &["/Delete", "/TN", &self.task(), "/F"]).await?;
            }
        } else if self.file.exists() {
            if restart {
                checked("systemctl", &["--user", "reset-failed", UNIT]).await?;
                checked("systemctl", &["--user", "restart", UNIT]).await?;
            } else {
                checked("systemctl", &["--user", "disable", "--now", UNIT]).await?;
            }
        }
        if !restart {
            remove(&self.file)?;
            if cfg!(target_os = "linux") {
                checked("systemctl", &["--user", "daemon-reload"]).await?;
            }
            if cfg!(windows) {
                remove(&self.root.join("launch.js"))?;
            }
        }
        Ok(())
    }
}
