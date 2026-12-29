; Extra steps for the Windows installer (electron-builder `nsis.include`).
;
; Over an existing install of the same appId (the previous maker's app) the stock
; installer keeps shortcuts "as they were": it only renames an existing Start menu
; link and never creates a missing one. On a machine where that link was moved
; away, Ayo would install without any Start menu entry. Create it when it is not
; there. Nothing here touches the AO home folder (~/.ao): the installer and
; uninstaller never delete it.
!macro customInstall
  ${ifNot} ${FileExists} "$newStartMenuLink"
    CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  ${endIf}
!macroend

; Ayo is a per-user app. The stock installer asks "all users or only me?" whenever it
; cannot decide, and an update started by the app's Restart button (`--updated`) stopped
; on that page on a clean machine instead of upgrading. Always install for the current user.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
