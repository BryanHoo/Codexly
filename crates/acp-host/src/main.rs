mod agents;
mod task;
mod transport;
mod validation;

use std::{path::PathBuf, process::ExitCode};

fn create_private_dir(path: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    std::fs::create_dir(path)
}

fn run(args: &[PathBuf]) -> ExitCode {
    if !(1..=2).contains(&args.len()) || !args.iter().all(|p| p.is_absolute()) {
        eprintln!("ACP 宿主需要应用数据目录的绝对路径");
        return ExitCode::FAILURE;
    }
    let mut directory = std::fs::DirBuilder::new();
    directory.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut directory, 0o700);
    if directory.create(&args[0]).is_err() {
        eprintln!("ACP_HOST_DIRECTORY_FAILED");
        return ExitCode::FAILURE;
    }
    execute(transport::run(args[0].join("agents"), args.get(1).cloned()))
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    #[cfg(unix)]
    if let [mode, shell, flags] = args.as_slice()
        && mode.as_os_str() == "--probe-shell-path"
    {
        return agents::probe_shell_path(shell, flags);
    }
    if args.len() == 1 && args[0].as_os_str() == "--version" {
        println!("codexly-acp-host/1");
        return ExitCode::SUCCESS;
    }
    if args.len() == 1 && args[0].as_os_str() == "--doctor" {
        return execute(agents::doctor());
    }
    run(&args)
}

static REAPERS: std::sync::LazyLock<tokio_util::task::TaskTracker> =
    std::sync::LazyLock::new(tokio_util::task::TaskTracker::new);

fn execute(task: impl Future<Output = Result<(), &'static str>>) -> ExitCode {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return ExitCode::FAILURE;
    };
    let result = runtime.block_on(async {
        let result = task.await;
        // EOF 会直接丢弃仍在处理请求的连接。退出前等待这些子进程完成回收，
        // 避免新宿主接管时旧适配器仍持有原生会话。
        REAPERS.close();
        REAPERS.wait().await;
        result
    });
    // stdout 故障时 stdin 可能仍在等待持锁进程，不能让阻塞读阻止宿主退出。
    runtime.shutdown_background();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            eprintln!("{reason}");
            ExitCode::FAILURE
        }
    }
}
