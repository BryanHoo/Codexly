//! 更新进程只从正在运行的全局安装定位目标。网络只决定已核实的版本号。
use crate::{
    cli,
    update_registry::{self, Sources},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha512};
use std::{
    fs,
    io::{self, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

const PACKAGE: &str = "@bryanhu/codexly";
const FAILED: &str = "UPDATE_INSTALL_FAILED";
pub(super) const ROLLBACK_FAILED: &str = "UPDATE_ROLLBACK_FAILED";
const UNAVAILABLE: &str = "UPDATE_NOT_AVAILABLE";
type Result<T> = std::result::Result<T, &'static str>;

fn report(value: Value) {
    // 即使父进程退出导致管道关闭，也要完成替换或回滚。
    let _ = writeln!(io::stdout().lock(), "{value}");
}
fn progress(phase: &str, percent: u8) {
    report(json!({"progress":{"phase":phase,"percent":percent}}));
}

fn command(program: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.env_remove("CODEXLY_LAN_PASSWORD")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd
}

fn private_dir() -> io::Result<TempDir> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder.prefix("codexly-update-").tempdir()
}

// 复制到安装目录外执行。父进程仅负责转发进度，工作进程独立持有备份和互斥锁。
pub async fn launch(node: &Path, version: &str, terminal: bool) -> io::Result<(TempDir, Child)> {
    let exe = std::env::current_exe()?;
    let dir = private_dir()?;
    let worker = dir
        .path()
        .join(format!("codexly-update{}", std::env::consts::EXE_SUFFIX));
    tokio::fs::copy(&exe, &worker).await?;
    let mut cmd = command(&worker);
    cmd.arg("--apply-update")
        .arg(exe)
        .arg(node)
        .arg(version)
        .kill_on_drop(false);
    if terminal {
        cmd.stdin(Stdio::inherit());
    }
    cmd.stdout(Stdio::piped());
    Ok((dir, cmd.spawn()?))
}

pub async fn apply(exe: PathBuf, node: PathBuf, version: &str) {
    let result = match std::env::home_dir() {
        Some(home) => prepare(&exe, &node, version, &home, Sources::default()).await,
        None => Err(FAILED),
    };
    let outcome = match result {
        Ok(data) => json!({"result":data}),
        Err(code) => json!({"error":code}),
    };
    report(outcome);
}

async fn prepare(
    exe: &Path,
    node: &Path,
    version: &str,
    home: &Path,
    sources: Sources,
) -> Result<Value> {
    progress("checking", 5);
    if update_registry::parse(version).is_none() {
        return Err("INVALID_REQUEST");
    }
    let current = update_registry::app_version().map_err(|_| FAILED)?;
    let (root, prefix) = update_registry::installation(exe, &current).ok_or(UNAVAILABLE)?;
    if exe != root.join("dist").join(server_name())
        || !exe.is_file()
        || !node.is_absolute()
        || !node.is_file()
    {
        return Err(UNAVAILABLE);
    }
    let home = home.join(".codexly");
    fs::create_dir_all(&home).map_err(|_| FAILED)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(home.join("web-update.lock"))
        .map_err(|_| FAILED)?;
    lock.try_lock().map_err(|_| UNAVAILABLE)?;
    let signal = cli::signal().map_err(|_| FAILED)?;
    let work = private_dir().map_err(|_| FAILED)?;
    let npm = Npm {
        node,
        work: work.path(),
    };
    let (target, backup, new) = tokio::select! {
        _ = signal => return Err(FAILED),
        result = npm.stage(root, &current, version, sources) => result?,
    };
    // 最后一次确认安装身份，避免在下载期间另一个工具已更换全局包。
    if update_registry::installation(exe, &current).is_none() {
        return Err(UNAVAILABLE);
    }
    let elevated = cfg!(target_os = "linux")
        && tempfile::tempfile_in(root.parent().ok_or(FAILED)?)
            .is_err_and(|e| e.kind() == io::ErrorKind::PermissionDenied);
    progress("installing", 80);
    // 进入写入阶段后不响应取消，避免 npm 尚未收尾就并发启动回滚。
    if npm.replace(prefix, &new, elevated).await.is_err()
        || verify(root, &target, true).await.is_err()
    {
        progress("rolling-back", 90);
        if let Err(code) = npm
            .rollback(root, prefix, &backup, &current.to_string(), elevated)
            .await
        {
            let _ = work.keep();
            let _ = writeln!(
                io::stderr(),
                "更新失败且回滚未完成，旧包保留在 {}",
                backup.display()
            );
            return Err(code);
        }
        return Err(FAILED);
    }
    progress("completed", 100);
    Ok(
        json!({"appVersion":current.to_string(),"latestVersion":target,"status":"restart-required","releaseNotes":null,"updateAvailable":false}),
    )
}

fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), target)?;
        } else {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    Ok(())
}

struct Npm<'a> {
    node: &'a Path,
    work: &'a Path,
}
impl Npm<'_> {
    async fn stage(
        &self,
        root: &Path,
        current: &semver::Version,
        version: &str,
        mut sources: Sources,
    ) -> Result<(String, PathBuf, PathBuf)> {
        let target = update_registry::resolve(current, version, &sources).await?;
        progress("backing-up", 10);
        let old = self.work.join("original");
        let source = root.to_owned();
        let dest = old.clone();
        tokio::task::spawn_blocking(move || copy_tree(&source, &dest))
            .await
            .map_err(|_| FAILED)?
            .map_err(|_| FAILED)?;
        let backup = self.bundle(&old, &current.to_string()).await?;
        progress("downloading", 30);
        codexly_service::npm_registry::prefer_fastest(
            &mut sources.registries,
            codexly_service::npm_registry::APP_METADATA,
        )
        .await;
        let new = self.download(&target, &sources).await?;
        Ok((target, backup, new))
    }

    fn command(&self, elevated: bool) -> Result<Command> {
        if !self.node.is_absolute() {
            return Err(FAILED);
        }
        let bin = self.node.parent().ok_or(FAILED)?;
        let npm = if cfg!(windows) {
            bin.join("node_modules/npm/bin/npm-cli.js")
        } else {
            bin.join("../lib/node_modules/npm/bin/npm-cli.js")
        };
        let bundled = npm.is_file() || cfg!(windows);
        let program = if bundled { self.node } else { Path::new("npm") };
        let mut cmd = if elevated {
            let mut cmd = command(Path::new("sudo"));
            if io::stdin().is_terminal() {
                cmd.stdin(Stdio::inherit());
            } else {
                cmd.arg("-n");
            }
            cmd.arg("--").arg(program);
            cmd
        } else {
            command(program)
        };
        if bundled {
            cmd.arg(npm);
        }
        cmd.current_dir(self.work).stderr(if elevated {
            Stdio::inherit()
        } else {
            Stdio::null()
        });
        Ok(cmd)
    }

    async fn download(&self, version: &str, sources: &Sources) -> Result<PathBuf> {
        for (index, registry) in sources.registries.iter().enumerate() {
            let stage = self.work.join(format!("stage-{index}"));
            let mut cmd = self.command(false)?;
            cmd.args([
                "install",
                "--global",
                "--ignore-scripts",
                "--include=optional",
                "--no-audit",
                "--no-fund",
                "--fetch-retries=0",
                "--fetch-timeout=30000",
            ])
            .arg(format!("--registry={registry}"))
            .arg(format!("--@bryanhu:registry={registry}"))
            .arg("--prefix")
            .arg(&stage)
            .arg(format!("{PACKAGE}@{version}"));
            if run(&mut cmd).await.is_err() {
                continue;
            }
            let modules = if cfg!(windows) {
                "node_modules"
            } else {
                "lib/node_modules"
            };
            let root = stage.join(modules).join(PACKAGE);
            if let Ok(file) = self.bundle(&root, version).await {
                return Ok(file);
            }
        }
        Err(FAILED)
    }

    async fn bundle(&self, root: &Path, version: &str) -> Result<PathBuf> {
        let (mut manifest, host) = verify(root, version, false).await?;
        // 仅编辑临时副本。把精确同版宿主打进离线包，回滚无需重连 Registry。
        manifest["bundleDependencies"] = json!([host]);
        fs::write(root.join("package.json"), manifest.to_string()).map_err(|_| FAILED)?;
        let mut cmd = self.command(false)?;
        cmd.args([
            "pack",
            "--offline",
            "--ignore-scripts",
            "--json",
            "--pack-destination",
        ])
        .arg(self.work)
        // npm 从其他目录打包绝对路径时可能静默跳过 bundled dependencies。
        .current_dir(root)
        .arg(".");
        let output = run(&mut cmd).await?;
        let data: Value = serde_json::from_slice(&output).map_err(|_| FAILED)?;
        let entry = &data[0];
        let filename = format!("bryanhu-codexly-{version}.tgz");
        if entry["name"] != PACKAGE
            || entry["version"] != version
            || entry["filename"] != filename
            || !entry["bundled"]
                .as_array()
                .is_some_and(|items| items.iter().any(|name| name == &host))
        {
            return Err(FAILED);
        }
        // files 白名单可能漏掉磁盘上存在的文件，尤其是宿主包里的可执行文件。
        let files = entry["files"].as_array().ok_or(FAILED)?;
        for path in [
            "dist/cli.js".to_owned(),
            "dist/web/index.html".to_owned(),
            format!("dist/{}", server_name()),
            format!(
                "node_modules/{host}/acp-host{}",
                std::env::consts::EXE_SUFFIX
            ),
        ] {
            if !files.iter().any(|file| file["path"] == path) {
                return Err(FAILED);
            }
        }
        #[cfg(windows)]
        if !files
            .iter()
            .any(|file| file["path"] == "dist/codexly-web-server-login-win32-x64.exe")
        {
            return Err(FAILED);
        }
        let path = self.work.join(filename);
        let integrity = entry["integrity"].as_str().ok_or(FAILED)?.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut file = fs::File::open(&path).map_err(|_| FAILED)?;
            let mut hash = Sha512::new();
            let mut buf = [0; 65536];
            loop {
                let n = file.read(&mut buf).map_err(|_| FAILED)?;
                if n == 0 {
                    break;
                }
                hash.update(&buf[..n]);
            }
            if format!("sha512-{}", STANDARD.encode(hash.finalize())) != integrity {
                return Err(FAILED);
            }
            Ok(path)
        })
        .await
        .map_err(|_| FAILED)?
    }

    async fn rollback(
        &self,
        root: &Path,
        prefix: &Path,
        backup: &Path,
        version: &str,
        elevated: bool,
    ) -> Result<()> {
        if self.replace(prefix, backup, elevated).await.is_err()
            || verify(root, version, true).await.is_err()
        {
            return Err(ROLLBACK_FAILED);
        }
        Ok(())
    }

    async fn replace(&self, prefix: &Path, archive: &Path, elevated: bool) -> Result<()> {
        let mut cmd = self.command(elevated)?;
        // 父进程仍接收终端信号，写入中的 npm 必须自行结束，不能因 Ctrl+C 留下半个包。
        #[cfg(unix)]
        if !elevated {
            cmd.process_group(0);
        }
        cmd.args([
            "install",
            "--global",
            "--offline",
            "--include=optional",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--prefix",
        ])
        .arg(prefix)
        .arg(archive);
        run(&mut cmd).await.map(|_| ())
    }
}

async fn run(cmd: &mut Command) -> Result<Vec<u8>> {
    let result = timeout(Duration::from_secs(120), cmd.output())
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
    if !result.status.success() {
        return Err(FAILED);
    }
    Ok(result.stdout)
}

fn server_name() -> String {
    let (platform, arch) = crate::diagnostics::platform();
    format!(
        "codexly-web-server-{platform}-{arch}{}",
        std::env::consts::EXE_SUFFIX
    )
}

pub fn manifest(root: &Path, name: &str, version: &str) -> Result<Value> {
    let value: Value =
        serde_json::from_slice(&fs::read(root.join("package.json")).map_err(|_| FAILED)?)
            .map_err(|_| FAILED)?;
    if value["name"] != name || value["version"] != version {
        return Err(FAILED);
    }
    Ok(value)
}

pub fn host_manifest(dir: &Path, name: &str, version: &str) -> Result<()> {
    let (platform, arch) = crate::diagnostics::platform();
    let host = manifest(dir, name, version)?;
    if host["cpu"] != json!([arch])
        || host["os"] != json!([platform])
        || (cfg!(target_os = "linux") && host["libc"] != json!(["glibc"]))
    {
        return Err(FAILED);
    }
    Ok(())
}

async fn verify(root: &Path, version: &str, ready: bool) -> Result<(Value, String)> {
    let (platform, arch) = crate::diagnostics::platform();
    let host_name = format!("{PACKAGE}-acp-host-{platform}-{arch}");
    let app = manifest(root, PACKAGE, version)?;
    let host_root = root.join("node_modules").join(&host_name);
    host_manifest(&host_root, &host_name, version)?;
    if app["bin"]["codexly"] != "dist/cli.js"
        || app["bin"]["codeagent"] != "dist/cli.js"
        || app["optionalDependencies"][&host_name] != version
    {
        return Err(FAILED);
    }
    let dist = root.join("dist");
    let suffix = std::env::consts::EXE_SUFFIX;
    #[cfg(windows)]
    if !dist
        .join("codexly-web-server-login-win32-x64.exe")
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 0)
    {
        return Err(FAILED);
    }
    let server = dist.join(server_name());
    let agent = host_root.join(format!("acp-host{suffix}"));
    for file in [
        &server,
        &agent,
        &dist.join("cli.js"),
        &dist.join("web/index.html"),
    ] {
        if !file
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() > 0)
        {
            return Err(FAILED);
        }
    }
    for (file, expected) in [
        (&server, format!("Codexly {version}")),
        (&agent, "codexly-acp-host/1".to_owned()),
    ] {
        let output = timeout(
            Duration::from_secs(15),
            command(file).arg("--version").output(),
        )
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
        if !output.status.success() || String::from_utf8_lossy(&output.stdout).trim() != expected {
            return Err(FAILED);
        }
    }
    if ready {
        timeout(Duration::from_secs(20), probe(&server, &agent, &dist))
            .await
            .map_err(|_| FAILED)??;
    }
    Ok((app, host_name))
}

// 新进程必须能完成空库启动并实际提供 Web 页面。探针不导入用户数据库，也不向 Agent 发送任务。
async fn probe(server: &Path, agent: &Path, dist: &Path) -> Result<()> {
    let temp = private_dir().map_err(|_| FAILED)?;
    let config = json!({"applicationDirectory":temp.path(),"standaloneCwd":temp.path(),"staticRoot":dist.join("web"),
        "host":"127.0.0.1","port":0,"node":server,"acpHost":agent});
    let mut child = command(server)
        .env("HOME", temp.path())
        .env("USERPROFILE", temp.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| FAILED)?;
    let mut stdin = child.stdin.take().ok_or(FAILED)?;
    stdin
        .write_all(format!("{config}\n").as_bytes())
        .await
        .map_err(|_| FAILED)?;
    let mut line = String::new();
    BufReader::new(child.stdout.take().ok_or(FAILED)?)
        .read_line(&mut line)
        .await
        .map_err(|_| FAILED)?;
    let port = line.trim().parse::<u16>().map_err(|_| FAILED)?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| FAILED)?;
    let response = client
        .get(format!("http://127.0.0.1:{port}/"))
        .send()
        .await
        .map_err(|_| FAILED)?;
    if !response.status().is_success() || response.bytes().await.map_err(|_| FAILED)?.is_empty() {
        return Err(FAILED);
    }
    // 静态首页响应不能证明宿主握手成功。使用只读接口触发真实的私有协议调用。
    let progress = client
        .get(format!("http://127.0.0.1:{port}/v1/acp/registry/progress"))
        .send()
        .await
        .map_err(|_| FAILED)?
        .error_for_status()
        .map_err(|_| FAILED)?
        .bytes()
        .await
        .map_err(|_| FAILED)?;
    if !serde_json::from_slice::<Value>(&progress).is_ok_and(|v| v["operations"].is_array()) {
        return Err(FAILED);
    }
    drop(stdin);
    if !child.wait().await.map_err(|_| FAILED)?.success() {
        return Err(FAILED);
    }
    Ok(())
}

pub async fn global_root(node: &Path) -> Result<PathBuf> {
    let work = private_dir().map_err(|_| FAILED)?;
    let mut cmd = Npm {
        node,
        work: work.path(),
    }
    .command(false)?;
    let bytes = run(cmd.args(["root", "--global"])).await?;
    let path = PathBuf::from(std::str::from_utf8(&bytes).map_err(|_| FAILED)?.trim());
    if !path.is_absolute() {
        return Err(FAILED);
    }
    Ok(path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use axum::{Json, Router, routing::get};
    use std::os::unix::fs::PermissionsExt;

    fn fixture(root: &Path, version: &str, ready: bool) -> PathBuf {
        let (os, cpu) = crate::diagnostics::platform();
        let name = format!("{PACKAGE}-acp-host-{os}-{cpu}");
        let host = root.join("node_modules").join(&name);
        let dist = root.join("dist");
        fs::create_dir_all(&host).unwrap();
        fs::create_dir_all(dist.join("web")).unwrap();
        fs::write(
            root.join("package.json"),
            json!({
                "name":PACKAGE,"version":version,"files":["dist"],"bin":{"codexly":"dist/cli.js","codeagent":"dist/cli.js"},
                "optionalDependencies":{&name:version}
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            host.join("package.json"),
            json!({
                "name":name,"version":version,"os":[os],"cpu":[cpu],"libc":["glibc"]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(dist.join("web/index.html"), "ok").unwrap();
        fs::write(dist.join("cli.js"), "#!/usr/bin/env node\n").unwrap();
        let server = dist.join(format!("codexly-web-server-{os}-{cpu}"));
        let agent = host.join("acp-host");
        fs::write(&agent, "#!/bin/sh\necho codexly-acp-host/1\n").unwrap();
        let script = format!(
            r#"#!/usr/bin/env node
if(process.argv[2]==="--version") console.log("Codexly {version}");
else {{
  const server=require("node:http").createServer((q,r)=>r.end(q.url==="/"?"ok":JSON.stringify({{operations:{ready}?[]:null}})));
  process.stdin.once("data",()=>server.listen(0,"127.0.0.1",()=>console.log(server.address().port)));
  process.stdin.once("end",()=>server.close());
}}
"#
        );
        fs::write(&server, script).unwrap();
        for file in [&server, &agent] {
            fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
        }
        server
    }

    #[tokio::test]
    async fn offline_replacement_and_recovery_include_platform_host() {
        let dir = private_dir().unwrap();
        let home = dir.path();
        let root = home.join("lib/node_modules").join(PACKAGE);
        let current = update_registry::app_version().unwrap().to_string();
        let exe = fixture(&root, &current, true);
        let output = command(Path::new("node"))
            .args(["-p", "process.execPath"])
            .output()
            .await
            .unwrap();
        let node = PathBuf::from(String::from_utf8(output.stdout).unwrap().trim());
        let npm = Npm {
            node: &node,
            work: home,
        };
        let incomplete = home.join("incomplete");
        fixture(&incomplete, &current, true);
        let mut package = manifest(&incomplete, PACKAGE, &current).unwrap();
        package["files"] = json!(["dist/cli.js"]);
        fs::write(incomplete.join("package.json"), package.to_string()).unwrap();
        assert_eq!(npm.bundle(&incomplete, &current).await, Err(FAILED));

        // 使用真实 npm 和本机临时 Registry，所有全局安装都显式指定测试前缀。
        for (target, ready) in [("100.0.1", false), ("100.0.2", true)] {
            let staged = home.join(target);
            fixture(&staged, target, ready);
            let tarball = fs::read(npm.bundle(&staged, target).await.unwrap()).unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let mut manifest = manifest(&staged, PACKAGE, target).unwrap();
            manifest["dist"] = json!({"tarball":format!("{url}/app.tgz"),"integrity":format!("sha512-{}",STANDARD.encode(Sha512::digest(&tarball)))});
            let tags = json!({"latest":target});
            let metadata = json!({"name":PACKAGE,"dist-tags":tags,"versions":{target:manifest}});
            let registry = Router::new()
                .route(
                    "/-/package/{name}/dist-tags",
                    get(move || async move { Json(tags) }),
                )
                .route("/app.tgz", get(move || async move { tarball }))
                .route("/{name}", get(move || async move { Json(metadata) }));
            let task = tokio::spawn(async move { axum::serve(listener, registry).await.unwrap() });
            let result = prepare(
                &exe,
                &node,
                target,
                home,
                Sources {
                    registries: [url.clone(), url],
                    changelog: String::new(),
                },
            )
            .await;
            task.abort();
            if ready {
                assert_eq!(result.unwrap()["latestVersion"], target);
                verify(&root, target, true).await.unwrap();
            } else {
                assert_eq!(result, Err(FAILED));
                verify(&root, &current, true).await.unwrap();
                assert!(home.join("bin/codexly").exists(), "必须真正执行回滚安装");
            }
        }
        // npm 能安装备份，但恢复后的服务无法启动，不能提示用户直接重试。
        let broken = home.join("bryanhu-codexly-100.0.1.tgz");
        assert!(broken.exists());
        assert_eq!(
            npm.rollback(&root, home, &broken, "100.0.1", false).await,
            Err("UPDATE_ROLLBACK_FAILED")
        );
    }
}
