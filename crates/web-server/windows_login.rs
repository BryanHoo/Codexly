#![windows_subsystem = "windows"]
#![forbid(unsafe_code)]

// 计划任务的 Hidden 只控制列表可见性。GUI 入口无控制台，等待相邻的固定服务程序退出，
// 让任务计划程序按服务的真实退出码重试。不能从配置或参数指定待执行程序。
use std::{
    env, io,
    os::windows::process::CommandExt,
    process::{self, Command, Stdio},
};

fn run() -> io::Result<i32> {
    let server = env::current_exe()?.with_file_name("codexly-web-server-win32-x64.exe");
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.len() != 4 || args[0] != "autostart" || args[1] != "run" || args[2] != "--config" {
        return Ok(1);
    }
    let status = Command::new(server)
        .args(args)
        .creation_flags(0x08000000)
        .env_remove("CODEXLY_LAN_PASSWORD")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    Ok(status.code().unwrap_or(1))
}

fn main() {
    process::exit(run().unwrap_or(1));
}
