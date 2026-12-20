!macro NSIS_HOOK_PREINSTALL
  nsExec::ExecToLog 'taskkill /F /IM "zeroquota.exe" /T'
  nsExec::ExecToLog 'taskkill /F /IM "gotohp-cli.exe" /T'
  Sleep 500
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::ExecToLog 'taskkill /F /IM "zeroquota.exe" /T'
  nsExec::ExecToLog 'taskkill /F /IM "gotohp-cli.exe" /T'
  Sleep 500
!macroend
