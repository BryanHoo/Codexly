use crate::infrastructure::diagnostics::{self, DiagnosticLevel};

pub(super) fn report(event: &str, message: String) {
    if event == "acp_host_process_exited" {
        diagnostics::record(
            DiagnosticLevel::Info,
            event,
            Some(message),
            Default::default(),
        );
    } else {
        diagnostics::record_error(event, message);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use codexly_service::acp_process::ProcessGuard;
    use tokio::process::Command;
    #[tokio::test]
    async fn shutdown_records_original_host_exit_before_cleanup() {
        use crate::infrastructure::diagnostics::test_support::Capture;

        let capture = Capture::start();
        for (script, expected) in [
            ("exit 7", "exit status: 7"),
            ("kill -KILL $$", "signal: 9 (SIGKILL)"),
        ] {
            let mut command = Command::new("sh");
            command.args(["-c", script]).kill_on_drop(true);
            let guard = ProcessGuard::configure(&mut command, super::report).unwrap();
            let mut child = command.spawn().unwrap();
            let guard = guard.attach(&child).unwrap();
            guard.shutdown(&mut child).await;

            assert!(capture.take().iter().any(|record| {
                record["event"] == "acp_host_process_exited" && record["message"] == expected
            }));
        }
    }
}
