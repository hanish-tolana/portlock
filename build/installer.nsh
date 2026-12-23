; Drawgate installer additions (NSIS, included by electron-builder).
; Installs the background service as a scheduled task that runs as SYSTEM at startup,
; starts the tray app at sign-in, and on uninstall asks for the Drawgate password,
; undoes every rule and removes the task again.

!macro customInstall
  ; Run the service as SYSTEM at every startup, and right now.
  nsExec::ExecToLog 'schtasks /Create /F /TN "Drawgate" /SC ONSTART /RU "SYSTEM" /RL HIGHEST /TR "\"$INSTDIR\resources\app.asar.unpacked\service\run-service.cmd\""'
  ; A task made by schtasks does not start on battery, stops when the laptop is unplugged and is ended after 3 days.
  ; The service must run always, and come back by itself if it ever stops.
  nsExec::ExecToLog 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Set-ScheduledTask -TaskName Drawgate -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 100 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable)"'
  nsExec::ExecToLog 'schtasks /Run /TN "Drawgate"'
  ; The tray app for every user at sign-in.
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "Drawgate" '"$INSTDIR\Drawgate.exe" --tray'
!macroend

!macro customUnInit
  ; The password gate. Exit code 0 lets the uninstall continue.
  ExecWait '"$INSTDIR\Drawgate.exe" --uninstall-check' $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "Drawgate was not uninstalled: the password was not entered."
    Abort
  ${EndIf}
!macroend

!macro customUnInstall
  nsExec::ExecToLog 'taskkill /F /IM Drawgate.exe'
  ; Undo every rule while the files are still here, then remove the task.
  nsExec::ExecToLog 'schtasks /End /TN "Drawgate"'
  nsExec::ExecToLog '"$INSTDIR\resources\app.asar.unpacked\service\run-service.cmd" --cleanup'
  nsExec::ExecToLog 'schtasks /Delete /F /TN "Drawgate"'
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "Drawgate"
  ; A real uninstall (not an update) also forgets the password and settings, so a later install starts fresh.
  ${ifNot} ${isUpdated}
    ReadEnvStr $1 ProgramData
    ${If} $1 != ""
      RMDir /r "$1\Drawgate"
    ${EndIf}
  ${endIf}
!macroend
