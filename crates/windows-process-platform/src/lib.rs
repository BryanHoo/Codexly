#[cfg(all(windows, feature = "daemon"))]
pub mod daemon;
#[cfg(all(windows, feature = "desktop"))]
pub mod diagnostics;
#[cfg(all(windows, feature = "desktop"))]
mod notifications;
#[cfg(windows)]
mod terminal_job;
#[cfg(all(windows, feature = "desktop"))]
pub use notifications::TaskNotificationHandle;
#[cfg(windows)]
pub use terminal_job::TerminalJob;

#[cfg(all(windows, feature = "desktop"))]
mod platform {
    use std::{
        ffi::{OsStr, OsString},
        os::windows::ffi::{OsStrExt, OsStringExt},
        sync::atomic::{AtomicBool, Ordering},
    };

    use windows::{
        Win32::System::Environment::ExpandEnvironmentStringsW,
        Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress},
        core::{PCWSTR, s, w},
    };

    const ALLOC_CONSOLE_MODE_NO_WINDOW: i32 = 2;
    const ALLOC_CONSOLE_RESULT_NEW_CONSOLE: i32 = 1;
    const ALLOC_CONSOLE_RESULT_EXISTING_CONSOLE: i32 = 2;
    static HAS_HIDDEN_CONSOLE: AtomicBool = AtomicBool::new(false);

    #[repr(C)]
    struct AllocConsoleOptions {
        mode: i32,
        use_show_window: i32,
        show_window: u16,
    }
    const _: () = assert!(std::mem::size_of::<AllocConsoleOptions>() == 12);

    type AllocConsoleWithOptions =
        unsafe extern "system" fn(*const AllocConsoleOptions, *mut i32) -> i32;

    pub fn initialize_hidden_console() {
        let initialized = unsafe { allocate_hidden_console() };
        HAS_HIDDEN_CONSOLE.store(initialized, Ordering::Release);
    }

    pub fn has_hidden_console() -> bool {
        HAS_HIDDEN_CONSOLE.load(Ordering::Acquire)
    }

    pub fn expand_environment_strings(value: &OsStr) -> Option<OsString> {
        let source = value.encode_wide().chain([0]).collect::<Vec<_>>();
        let required = unsafe { ExpandEnvironmentStringsW(PCWSTR(source.as_ptr()), None) };
        if required == 0 {
            return None;
        }
        let mut output = vec![0_u16; required as usize];
        let written = unsafe {
            ExpandEnvironmentStringsW(PCWSTR(source.as_ptr()), Some(output.as_mut_slice()))
        };
        if written == 0 || written > required {
            return None;
        }
        // API 返回值包含末尾 NUL，OsString 只保留实际环境变量展开结果。
        Some(OsString::from_wide(
            &output[..written.saturating_sub(1) as usize],
        ))
    }

    unsafe fn allocate_hidden_console() -> bool {
        // Resolve dynamically so the application still starts on Windows versions before 11 24H2.
        let Ok(kernel32) = (unsafe { GetModuleHandleW(w!("kernel32.dll")) }) else {
            return false;
        };
        let Some(address) = (unsafe { GetProcAddress(kernel32, s!("AllocConsoleWithOptions")) })
        else {
            return false;
        };
        // SAFETY: the symbol name and ABI match AllocConsoleWithOptions from ConsoleApi.h.
        let allocate: AllocConsoleWithOptions = unsafe { std::mem::transmute(address) };
        let options = AllocConsoleOptions {
            mode: ALLOC_CONSOLE_MODE_NO_WINDOW,
            use_show_window: 0,
            show_window: 0,
        };
        let mut result = 0;
        // SAFETY: both pointers remain valid for the duration of the synchronous system call.
        let status = unsafe { allocate(&options, &mut result) };
        status >= 0
            && matches!(
                result,
                ALLOC_CONSOLE_RESULT_NEW_CONSOLE | ALLOC_CONSOLE_RESULT_EXISTING_CONSOLE
            )
    }
}

#[cfg(all(windows, feature = "desktop"))]
pub use platform::{expand_environment_strings, has_hidden_console, initialize_hidden_console};

#[cfg(not(windows))]
pub fn initialize_hidden_console() {}

#[cfg(not(windows))]
pub fn has_hidden_console() -> bool {
    false
}

/// 仅进程已退出或 PID 不存在时回收目录锁。拒绝访问或仍有活动进程时保留锁。
#[cfg(windows)]
pub fn process_missing(pid: u32) -> bool {
    use windows::Win32::{
        Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0},
        System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject},
    };
    // SAFETY: 只申请同步权限，不继承句柄，成功时由当前调用释放一次。
    unsafe {
        match OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            Ok(handle) => {
                // 父进程仍持有句柄时，已退出的宿主仍能被打开。零超时检查不会阻塞事件循环。
                let exited = WaitForSingleObject(handle, 0) == WAIT_OBJECT_0;
                let _ = CloseHandle(handle);
                exited
            }
            Err(error) => pid != 0 && error.code() == ERROR_INVALID_PARAMETER.to_hresult(),
        }
    }
}
