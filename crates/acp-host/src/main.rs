mod agents;
mod task;
mod transport;
mod validation;

use std::{path::PathBuf, process::ExitCode};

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
    if args.len() == 1 && args[0].as_os_str() == "--version" {
        println!("codexly-acp-host/1");
        return ExitCode::SUCCESS;
    }
    if args.len() == 1 && args[0].as_os_str() == "--doctor" {
        return execute(agents::doctor());
    }
    run(&args)
}

fn execute(task: impl Future<Output = Result<(), &'static str>>) -> ExitCode {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return ExitCode::FAILURE;
    };
    let result = runtime.block_on(task);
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
