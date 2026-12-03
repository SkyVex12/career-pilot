; Windows keeps protocol-action notifications in Notification Center after the sending
; process exits when its existing Start Menu shortcut has a ToastActivatorCLSID.
; This GUID is an identity marker. Activation itself goes through the URI below.
!define CORUBY_FEEDBACK_CLSID "{9E5EDB8E-2DA7-48B1-9BC2-03ECBA5D7F5F}"
!define CORUBY_FEEDBACK_SCHEME "Software\Classes\coruby-feedback"

!macro CoRubySetToastActivator SHORTCUT
  ${If} ${FileExists} "${SHORTCUT}"
    System::Store "S"
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
    ${If} $0 P<> 0
      ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
      ${If} $1 P<> 0
        ${IPersistFile::Load} $1 '("${SHORTCUT}",${STGM_READWRITE}).r6'
        ${If} $6 = 0
          ${IUnknown::QueryInterface} $0 '("${IID_IPropertyStore}",.r2)'
          ${If} $2 P<> 0
            System::Call '*(&g16 "${CORUBY_FEEDBACK_CLSID}")p.r3'
            System::Call '*${SYSSTRUCT_PROPERTYKEY}(${PKEY_AppUserModel_ToastActivatorCLSID})p.r4'
            System::Call '*${SYSSTRUCT_PROPVARIANT}(${VT_CLSID},,p r3)p.r5'
            ${IPropertyStore::SetValue} $2 '($4,$5).r6'
            ${If} $6 = 0
              ${IPropertyStore::Commit} $2 ""
              ${IPersistFile::Save} $1 '("${SHORTCUT}",1)'
            ${EndIf}
            System::Free $5
            System::Free $4
            System::Free $3
            ${IUnknown::Release} $2 ""
          ${EndIf}
        ${EndIf}
        ${IUnknown::Release} $1 ""
      ${EndIf}
      ${IUnknown::Release} $0 ""
    ${EndIf}
    System::Store "L"
  ${EndIf}
!macroend

!macro CoRubyRegisterSessionFeedback
  WriteRegStr SHCTX "${CORUBY_FEEDBACK_SCHEME}" "" "URL:CoRuby session feedback"
  WriteRegStr SHCTX "${CORUBY_FEEDBACK_SCHEME}" "URL Protocol" ""
  WriteRegStr SHCTX "${CORUBY_FEEDBACK_SCHEME}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" --background "%1"'
  !if "${STARTMENUFOLDER}" != ""
    !insertmacro CoRubySetToastActivator "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
  !else
    !insertmacro CoRubySetToastActivator "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  !endif
!macroend

!macro CoRubyUnregisterSessionFeedback
  ReadRegStr $0 SHCTX "${CORUBY_FEEDBACK_SCHEME}\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" --background "%1"'
    DeleteRegKey SHCTX "${CORUBY_FEEDBACK_SCHEME}"
  ${EndIf}
!macroend
