//! 只查询本机命名管道两端的系统账户和实际提权状态，不修改进程令牌。
use std::{
    io,
    os::windows::io::{AsRawHandle, BorrowedHandle},
};
use windows::{
    Win32::{
        Foundation::HANDLE,
        Security::{
            EqualSid, GetTokenInformation, SECURITY_MAX_SID_SIZE, TOKEN_ELEVATION, TOKEN_QUERY,
            TOKEN_USER, TokenElevation, TokenUser,
        },
        System::{
            Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
            Threading::{
                GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
    },
    core::Owned,
};

fn win32_error(error: windows::core::Error) -> io::Error {
    // 恢复 Win32 错误，调用方需要区分访问被拒绝和后台退出。
    let code = error.code().0 as u32;
    if code >> 16 == 0x8007 {
        io::Error::from_raw_os_error((code & 0xffff) as i32)
    } else {
        io::Error::other(error)
    }
}

fn process_token(process: HANDLE) -> io::Result<Owned<HANDLE>> {
    let mut token = HANDLE::default();
    // SAFETY: 成功时返回一个由调用者关闭的独立查询句柄。
    unsafe {
        OpenProcessToken(process, TOKEN_QUERY, &mut token).map_err(win32_error)?;
        Ok(Owned::new(token))
    }
}

fn elevated(token: HANDLE) -> io::Result<bool> {
    let mut info = TOKEN_ELEVATION::default();
    // SAFETY: TokenElevation 写入固定大小的 TOKEN_ELEVATION 结构。
    unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            Some(std::ptr::from_mut(&mut info).cast()),
            size_of_val(&info) as u32,
            &mut 0,
        )
        .map_err(win32_error)?;
    }
    Ok(info.TokenIsElevated != 0)
}

/// 先核对账户。不能对其他账户或无法识别的进程给出提权建议。
pub enum Peer {
    OtherAccount,
    SameAccount {
        local_elevated: bool,
        peer_elevated: bool,
    },
}

fn peer(pid: u32) -> io::Result<Peer> {
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct User {
        info: TOKEN_USER,
        sid: [u8; SECURITY_MAX_SID_SIZE as usize],
    }
    let mut users = [User {
        info: TOKEN_USER::default(),
        sid: [0; SECURITY_MAX_SID_SIZE as usize],
    }; 2];
    // SAFETY: PID 来自已连接的管道，仅申请查询权限。当前进程伪句柄无需关闭。
    let process = unsafe {
        Owned::new(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).map_err(win32_error)?)
    };
    let current = process_token(unsafe { GetCurrentProcess() })?;
    let remote = process_token(*process)?;
    // SAFETY: TokenUser 返回指向各自缓冲区内的 SID，比较结束前两个缓冲区都不移动。
    unsafe {
        for (buffer, handle) in users.iter_mut().zip([*current, *remote]) {
            GetTokenInformation(
                handle,
                TokenUser,
                Some(std::ptr::from_mut(buffer).cast()),
                size_of::<User>() as u32,
                &mut 0,
            )
            .map_err(win32_error)?;
        }
        if EqualSid(users[0].info.User.Sid, users[1].info.User.Sid).is_err() {
            return Ok(Peer::OtherAccount);
        }
    }
    Ok(Peer::SameAccount {
        local_elevated: elevated(*current)?,
        peer_elevated: elevated(*remote)?,
    })
}

pub fn server(pipe: BorrowedHandle<'_>) -> io::Result<Peer> {
    let mut pid = 0;
    // SAFETY: 管道在查询期间保持打开，PID 写入局部变量。
    unsafe { GetNamedPipeServerProcessId(HANDLE(pipe.as_raw_handle()), &mut pid) }
        .map_err(win32_error)?;
    peer(pid)
}

pub fn client(pipe: BorrowedHandle<'_>) -> io::Result<Peer> {
    let mut pid = 0;
    // SAFETY: 管道在查询期间保持打开，PID 写入局部变量。
    unsafe { GetNamedPipeClientProcessId(HANDLE(pipe.as_raw_handle()), &mut pid) }
        .map_err(win32_error)?;
    peer(pid)
}
