; Use Tauri's native passive mode for an ordinary Explorer launch. Its template
; owns the progress page, WebView2 provisioning, shortcuts and auto-close.
Caption "CoRuby Setup"
UninstallCaption "Uninstall CoRuby"
SetFont "Segoe UI" 9
ShowInstDetails nevershow

!include "${__FILEDIR__}\compact.nsh"
!include "${__FILEDIR__}\calendar-shortcut.nsh"
!include "${__FILEDIR__}\session-feedback.nsh"
Var CoRubyFailureReason
Var CoRubyCancelCaption

; Tauri owns the page sequence. Bind our leave callback at the point it inserts
; the stock installer progress page, after earlier pages have consumed their hooks.
!include "MUI2.nsh"
!macroundef MUI_PAGE_INSTFILES
!macro MUI_PAGE_INSTFILES
  !insertmacro MUI_PAGE_INIT
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE CoRubyInstallFilesLeave
  !define MUI_INSTFILESPAGE_ABORTHEADER_SUBTEXT "$CoRubyFailureReason"
  !insertmacro MUI_PAGEDECLARATION_INSTFILES
  !undef /noerrors MUI_INSTFILESPAGE_ABORTHEADER_SUBTEXT
!macroend

!define MUI_HEADERIMAGE_RIGHT
!define MUI_TEXTCOLOR "222328"
!define MUI_CUSTOMFUNCTION_GUIINIT CoRubyStartInstall
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.CoRubyStartUninstall
Var CoRubyDirectInstall

; This hidden section runs after page selection and before Tauri checks WebView2.
Section -CoRubyPrepareInstall
  Call CoRubyPrepareInstall
SectionEnd

; Expanded by the language include, after Tauri has declared its installer
; variables and registry keys. MUI calls this after .onInit, before any page.
!macro CoRubyInstallerCallbacks
  !insertmacro CoRubyProgressFunctions

  Function un.CoRubyStartUninstall
    StrCpy $CoRubyCancelCaption "$(coRubyCancel)"
  FunctionEnd

  Function CoRubyStartInstall
    StrCpy $CoRubyCancelCaption "$(coRubyCancel)"
    ${If} ${Silent}
      Return
    ${EndIf}
    Call CoRubySizeWindow
    ${If} $PassiveMode = 1
      Return
    ${EndIf}
    StrCpy $PassiveMode 1
    ${If} $UpdateMode != 1
      StrCpy $CoRubyDirectInstall 1
      ; Select in-place installation on the maintenance page, including repair
      ; of a registered copy whose executable or uninstaller is missing.
      StrCpy $UpdateMode 1
    ${EndIf}
  FunctionEnd

  Function CoRubyPrepareInstall
    ${IfNot} ${Silent}
      Call CoRubyShowProgress
    ${EndIf}
    ${If} $CoRubyDirectInstall = 1
      ; Normal installs and repairs still provision WebView2 and shortcuts.
      StrCpy $UpdateMode 0
    ${EndIf}
  FunctionEnd

  Function CoRubyInstallFilesLeave
    IfAbort 0 done
    ${NSD_GetText} $mui.InstFilesPage.Text $CoRubyFailureReason
    ${If} $CoRubyFailureReason == ""
      StrCpy $CoRubyFailureReason "$(MUI_TEXT_ABORT_SUBTITLE)"
    ${EndIf}
    ; NSIS enables and focuses IDCANCEL after this callback, then reads its caption.
    ; Reuse that native button for mouse, keyboard and screen reader dismissal.
    StrCpy $CoRubyCancelCaption "$(^CloseBtn)"
    ShowWindow $mui.InstFilesPage ${SW_HIDE}
    !insertmacro CoRubyPlace $mui.Button.Cancel 165 45 43 15 ${CORUBY_LAYOUT_FLAGS}
    ShowWindow $mui.Button.Cancel ${SW_SHOWNA}
    done:
  FunctionEnd
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; A manual install over a running app should ask before closing it. Use
  ; Tauri's interactive running-app check before its passive file replacement.
  ${If} $CoRubyDirectInstall = 1
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $PassiveMode 0
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    StrCpy $PassiveMode 1
  ${EndIf}
!macroend

!define CORUBY_CALENDAR_SCHEME "Software\Classes\coruby-calendar"

!macro CoRubyRegisterCalendarShortcut shortcut
  !insertmacro IsShortcutTarget "${shortcut}" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $0
  ${If} $0 = 1
    !insertmacro CoRubySetCalendarToastCLSID "${shortcut}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro CoRubyRegisterSessionFeedback
  WriteRegStr SHCTX "${CORUBY_CALENDAR_SCHEME}" "" "URL:CoRuby Calendar"
  WriteRegStr SHCTX "${CORUBY_CALENDAR_SCHEME}" "URL Protocol" ""
  WriteRegStr SHCTX "${CORUBY_CALENDAR_SCHEME}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" --calendar-reminder "%1"'
  ; Calendar and session feedback use the same notification identity. Apply its property
  ; to the Start menu shortcut on fresh installs and when the updater keeps an existing link.
  !insertmacro CoRubyRegisterCalendarShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  ${If} $AppStartMenuFolder != ""
    !insertmacro CoRubyRegisterCalendarShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro CoRubyUnregisterSessionFeedback
  ReadRegStr $0 SHCTX "${CORUBY_CALENDAR_SCHEME}\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" --calendar-reminder "%1"'
    DeleteRegKey SHCTX "${CORUBY_CALENDAR_SCHEME}"
  ${EndIf}
!macroend
