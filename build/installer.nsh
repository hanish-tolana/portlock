; Portlock installer additions (NSIS, included by electron-builder).
; Installs the background service as a scheduled task that runs as SYSTEM at startup,
; starts the tray app at sign-in, and on uninstall asks for the Portlock password,
; undoes every rule and removes the task again.

!macro customInstall
  ; Run the service as SYSTEM at every startup, and right now.
  nsExec::ExecToLog 'schtasks /Create /F /TN "Portlock" /SC ONSTART /RU "SYSTEM" /RL HIGHEST /TR "\"$INSTDIR\resources\app.asar.unpacked\service\run-service.cmd\""'
  nsExec::ExecToLog 'schtasks /Run /TN "Portlock"'
  ; The tray app for every user at sign-in.
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "Portlock" '"$INSTDIR\Portlock.exe" --tray'
!macroend

!macro customUnInit
  ; The password gate. Exit code 0 lets the uninstall continue.
  ExecWait '"$INSTDIR\Portlock.exe" --uninstall-check' $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "Portlock was not uninstalled: the password was not entered."
    Abort
  ${EndIf}
!macroend

!macro customUnInstall
  nsExec::ExecToLog 'taskkill /F /IM Portlock.exe'
  ; Undo every rule while the files are still here, then remove the task.
  nsExec::ExecToLog 'schtasks /End /TN "Portlock"'
  nsExec::ExecToLog '"$INSTDIR\resources\app.asar.unpacked\service\run-service.cmd" --cleanup'
  nsExec::ExecToLog 'schtasks /Delete /F /TN "Portlock"'
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "Portlock"
!macroend
