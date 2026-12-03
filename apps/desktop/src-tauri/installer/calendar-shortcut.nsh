!ifndef CORUBY_CALENDAR_SHORTCUT_NSH
!define CORUBY_CALENDAR_SHORTCUT_NSH
!include LogicLib.nsh
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"

; Protocol-only Win32 toasts use a stable stub CLSID on the Start menu link so
; Windows keeps delivered reminders in Notification Center after the banner fades.
!define CORUBY_CALENDAR_TOAST_CLSID "{B3E747B8-E775-4979-A5D7-8EF54F06AB53}"

!macro CoRubySetCalendarToastCLSID shortcut
  System::Store S
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IPersistFile} r1 ""
  ${If} $1 P<> 0
    ${IPersistFile::Load} $1 '("${shortcut}", ${STGM_READWRITE})i.r0'
    ${If} $0 = 0
      ${IUnknown::QueryInterface} $1 '("${IID_IPropertyStore}",.r2)'
      ${If} $2 P<> 0
        System::Alloc 20  ; PROPERTYKEY
        Pop $3
        System::Alloc 24  ; PROPVARIANT, large enough for either pointer width
        Pop $4
        System::Call 'propsys::PSGetPropertyKeyFromName(w "System.AppUserModel.ToastActivatorCLSID", p r3)i.r0'
        ${If} $0 = 0
          System::Call 'propsys::InitPropVariantFromCLSID(g "${CORUBY_CALENDAR_TOAST_CLSID}", p r4)i.r0'
          ${If} $0 = 0
            ${IPropertyStore::SetValue} $2 '($3,$4)i.r0'
            System::Call 'ole32::PropVariantClear(p r4)'
            ${If} $0 = 0
              ${IPropertyStore::Commit} $2 '()i.r0'
              ${If} $0 = 0
                ${IPersistFile::Save} $1 '("${shortcut}",1)i.r0'
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        ${If} $0 <> 0
          DetailPrint "Could not register calendar reminder history on the Start menu shortcut ($0)."
        ${EndIf}
        System::Free $4
        System::Free $3
        ${IUnknown::Release} $2 ""
      ${EndIf}
    ${EndIf}
    ${IUnknown::Release} $1 ""
  ${EndIf}
  System::Store L
!macroend
!endif
