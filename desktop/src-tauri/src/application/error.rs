use serde::{Serialize, ser::SerializeStruct, ser::Serializer};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("Codexly daemon is unavailable")]
    DaemonUnavailable,
    #[error("failed to enable login startup")]
    AutostartFailed,
    #[error(transparent)]
    Terminal(#[from] crate::domain::project_terminal::TerminalError),
    #[error("failed to check for a Codexly update")]
    AppUpdateCheckFailed,
    #[error("the selected Codexly update is no longer available")]
    AppUpdateUnavailable,
    #[error("failed to install the Codexly update")]
    AppUpdateInstallFailed,
    #[error("native request was cancelled")]
    RequestCancelled,
    #[error("filesystem request failed")]
    FilesystemRequestFailed,
    #[error("desktop pet window operation failed")]
    DesktopPetWindowFailed,
    #[error("project file window operation failed")]
    ProjectFileWindowFailed,
    #[error("workbench background is unavailable")]
    WorkbenchBackgroundUnavailable,
    #[error("tray operation failed")]
    TrayOperationFailed,
    #[error("failed to export diagnostics")]
    DiagnosticsExportFailed,
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let structured_error = match self {
            Self::DaemonUnavailable => Some(("DAEMON_UNAVAILABLE", self.to_string())),
            Self::Terminal(error) => Some((error.code(), error.to_string())),
            Self::RequestCancelled => Some(("REQUEST_CANCELLED", self.to_string())),
            _ => None,
        };
        if let Some((code, message)) = structured_error {
            let mut payload = serializer.serialize_struct("AppError", 2)?;
            payload.serialize_field("code", code)?;
            payload.serialize_field("message", &message)?;
            return payload.end();
        }
        serializer.serialize_str(&self.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn terminal_errors_preserve_stable_native_codes() {
        let error = AppError::from(crate::domain::project_terminal::TerminalError::ScopeMismatch);
        assert_eq!(
            serde_json::to_value(error).unwrap()["code"],
            "TERMINAL_SCOPE_MISMATCH"
        );
    }
}
