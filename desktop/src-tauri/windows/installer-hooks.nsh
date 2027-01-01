; Older clients exit through std::process::exit during an in-app update. Their
; runtime children can outlive them and keep installed executables mapped.
; Match full executable paths: never stop another installation or a user's CLI.
Var CodexlyRuntimeCleanupFailed

!macro CodexlyRuntimePaths action
  !insertmacro ${action} "acp-host.exe"
  ; The following paths are only used when replacing a pre-ACP installation.
  !insertmacro ${action} "runtime\codex\bin\codex.exe"
  !insertmacro ${action} "runtime\codex\bin\codex-code-mode-host.exe"
  !insertmacro ${action} "runtime\codex\codex-path\rg.exe"
  !insertmacro ${action} "runtime\codex\codex-resources\codex-command-runner.exe"
  !insertmacro ${action} "runtime\codex\codex-resources\codex-windows-sandbox-setup.exe"
  !insertmacro ${action} "runtime\codex\codex-resources\voice\bin\codex-voice-host.exe"
!macroend

!macro CodexlyMatchRuntime relativePath
  StrCmp $6 "$INSTDIR\${relativePath}" stop_runtime
!macroend

; Fail before copying/removing files if a protected or still-exiting process
; could not be stopped. Never leave a passive update in a file-retry dialog.
!macro CodexlyCheckRuntimeWritable relativePath
  ${If} $8 = 0
    ; 后台需结束调度循环并等待宿主清理。超过等待上限仍拒绝更新，不能终止正在执行的任务。
    !if "${relativePath}" == "codexly-daemon.exe"
      StrCpy $7 80
    !else
      StrCpy $7 20
    !endif
    ${DoWhile} $7 > 0
      ${If} ${FileExists} "$INSTDIR\${relativePath}"
        System::Call 'kernel32::CreateFileW(w "$INSTDIR\${relativePath}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p .r4'
        ${If} $4 P<> -1
          System::Call 'kernel32::CloseHandle(p r4)'
          StrCpy $7 0
        ${Else}
          Sleep 100
          IntOp $7 $7 - 1
          ${If} $7 = 0
            StrCpy $8 1
          ${EndIf}
        ${EndIf}
      ${Else}
        StrCpy $7 0
      ${EndIf}
    ${Loop}
  ${EndIf}
!macroend

!macro CodexlyRuntimeCleanupFunction prefix
Function ${prefix}CodexlyStopInstalledRuntimes
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  StrCpy $8 0
  ; 新版后台仍在使用本次安装时，先终止升级，不能把它的宿主当成旧版残留进程杀掉。
  !insertmacro CodexlyCheckRuntimeWritable "codexly-daemon.exe"
  ${If} $8 <> 0
    Goto cleanup_done
  ${EndIf}
  System::Call 'kernel32::GetTickCount() i .r9'
  System::Alloc 16384
  Pop $0
  ${If} $0 = 0
    StrCpy $8 1
    Goto cleanup_done
  ${EndIf}
  System::Call 'psapi::EnumProcesses(p r0, i 16384, *i .r1) i .r7'
  ${If} $7 = 0
  ${OrIf} $1 >= 16384
    StrCpy $8 1
    Goto cleanup_free
  ${EndIf}
  StrCpy $2 $0
  IntOp $3 $1 / 4
  ${DoWhile} $3 > 0
    System::Call '*$2(i .r4)'
    ; Query a stable handle, with only the rights needed to inspect and stop it.
    System::Call 'kernel32::OpenProcess(i 0x101001, i 0, i r4) p .r5'
    ${If} $5 <> 0
      StrCpy $7 ${NSIS_MAX_STRLEN}
      System::Call 'kernel32::QueryFullProcessImageNameW(p r5, i 0, w .r6, *i r7) i .r7'
      ${If} $7 <> 0
        !insertmacro CodexlyRuntimePaths CodexlyMatchRuntime
        Goto close_process
        stop_runtime:
          DetailPrint "Stopping installed runtime: $6"
          System::Call 'kernel32::GetTickCount() i .r7'
          IntOp $7 $7 - $9
          ${If} $7 >= 10000
            System::Call 'kernel32::CloseHandle(p r5)'
            StrCpy $8 1
            Goto cleanup_free
          ${EndIf}
          System::Call 'kernel32::WaitForSingleObject(p r5, i 0) i .r7'
          ${If} $7 <> 0
            System::Call 'kernel32::TerminateProcess(p r5, i 0)'
            System::Call 'kernel32::WaitForSingleObject(p r5, i 5000) i .r7'
            ${If} $7 <> 0
              StrCpy $8 1
            ${EndIf}
          ${EndIf}
      ${EndIf}
      close_process:
        System::Call 'kernel32::CloseHandle(p r5)'
    ${EndIf}
    IntOp $2 $2 + 4
    IntOp $3 $3 - 1
  ${Loop}
  cleanup_free:
    System::Free $0
    !insertmacro CodexlyRuntimePaths CodexlyCheckRuntimeWritable
  cleanup_done:
  StrCpy $CodexlyRuntimeCleanupFailed $8
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  ${If} $CodexlyRuntimeCleanupFailed <> 0
    SetErrorLevel 1
    Abort "Unable to stop the installed runtime. Close Codexly and retry the update."
  ${EndIf}
FunctionEnd
!macroend

!insertmacro CodexlyRuntimeCleanupFunction ""
!insertmacro CodexlyRuntimeCleanupFunction "un."

; Tauri 在钩子返回后还会调用 Restart Manager，关闭失败会直接终止安装。
; 先等主程序释放文件，再清理运行时，避免在用户保存工作时中断智能体。
; GUIINIT 引入时 MAINBINARYNAME 尚未定义，文件名需与 tauri.conf.json 一致。
!macro CodexlyWaitForAppExit attempts
  Push $0
  Push $1
  wait_for_app:
    StrCpy $1 ${attempts}
    ${DoWhile} $1 > 0
      IfFileExists "$INSTDIR\codexly.exe" 0 app_exited
      System::Call 'kernel32::CreateFileW(w "$INSTDIR\codexly.exe", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p .r0'
      ${If} $0 P<> -1
        System::Call 'kernel32::CloseHandle(p r0)'
        Goto app_exited
      ${EndIf}
      Sleep 250
      IntOp $1 $1 - 1
    ${Loop}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Cannot replace $INSTDIR\codexly.exe. Quit Codexly completely, then click Retry." /SD IDCANCEL IDRETRY wait_for_app
    SetErrorLevel 1
    Abort "Cannot replace $INSTDIR\codexly.exe."
  app_exited:
  Pop $1
  Pop $0
!macroend

; /P /UPDATE 可能先调用旧版卸载程序，需在维护页面之前给更新进程留出退出时间。
!define MUI_CUSTOMFUNCTION_GUIINIT CodexlyBeforeInstallerUI
Function CodexlyBeforeInstallerUI
  Push $0
  ClearErrors
  ${GetOptions} $CMDLINE "/UPDATE" $0
  ${IfNot} ${Errors}
    !insertmacro CodexlyWaitForAppExit 80
    Call CodexlyStopInstalledRuntimes
  ${EndIf}
  ClearErrors
  Pop $0
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  !insertmacro CodexlyWaitForAppExit 8
  Call CodexlyStopInstalledRuntimes
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CodexlyWaitForAppExit 8
  Call un.CodexlyStopInstalledRuntimes
!macroend
