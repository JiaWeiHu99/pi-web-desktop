; Pi Web Desktop - NSIS hooks
; Folder context menu entries are written at app runtime (see main.js +
; lib/shell-integration.js) so that portable/zip builds get the feature too.
; On uninstall we only need to clean them up, otherwise Explorer keeps an entry
; pointing at a deleted exe.
!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\Directory\shell\PiWeb"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\PiWeb"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\PiWebTest"
!macroend
