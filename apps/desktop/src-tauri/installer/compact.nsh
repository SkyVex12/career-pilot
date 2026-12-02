; Dialog units follow the installer font and Windows display scale.
!define CORUBY_LAYOUT_FLAGS 0x0014 ; SWP_NOZORDER | SWP_NOACTIVATE
!define CORUBY_FRAME_FLAGS 0x0034  ; also SWP_FRAMECHANGED
!define CORUBY_ASYNC_FLAGS 0x4014  ; also SWP_ASYNCWINDOWPOS (section worker)
!define CORUBY_ICON_STYLE 0x50000003 ; WS_CHILD | WS_VISIBLE | SS_ICON

!macro CoRubyDialogRect X Y W H
  System::Call '* (i ${X}, i ${Y}, i ${W}, i ${H}) p .r9'
  System::Call 'user32::MapDialogRect(p $HWNDPARENT, p r9)'
  System::Call '*$9(i .r0, i .r1, i .r2, i .r3)'
  System::Free $9
!macroend

!macro CoRubyPlace HWND X Y W H FLAGS
  !insertmacro CoRubyDialogRect ${X} ${Y} ${W} ${H}
  System::Call 'user32::SetWindowPos(p ${HWND}, p 0, i r0, i r1, i r2, i r3, i ${FLAGS})'
!macroend

!macro CoRubyProgressFunctions
  Function CoRubySizeWindow
    System::Store "S"
    ; Keep the original center and the accessible window name when removing the frame.
    !insertmacro CoRubyDialogRect 0 0 220 66
    System::Call '* (i, i, i, i) p .r9'
    System::Call 'user32::GetWindowRect(p $HWNDPARENT, p r9)'
    System::Call '*$9(i .r0, i .r1, i .r4, i .r5)'
    System::Free $9
    IntOp $0 $0 + $4
    IntOp $0 $0 - $2
    IntOp $0 $0 / 2
    IntOp $1 $1 + $5
    IntOp $1 $1 - $3
    IntOp $1 $1 / 2

    ; Strip the caption, system menu, resize frame, min/max boxes and DS_MODALFRAME.
    System::Call 'user32::GetWindowLongW(p $HWNDPARENT, i -16) i .r6'
    IntOp $6 $6 & 0xFF30FF7F
    System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -16, i r6)'
    ; Clear dialog, window, client and static edges from the extended style.
    System::Call 'user32::GetWindowLongW(p $HWNDPARENT, i -20) i .r6'
    IntOp $6 $6 & 0xFFFDFCFE
    System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -20, i r6)'
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i r0, i r1, i r2, i r3, i ${CORUBY_FRAME_FLAGS})'

    ShowWindow $mui.Header.Background ${SW_HIDE}
    ShowWindow $mui.Header.Image ${SW_HIDE}
    ShowWindow $mui.Line.Standard ${SW_HIDE}
    ShowWindow $mui.Line.FullWindow ${SW_HIDE}
    GetDlgItem $7 $HWNDPARENT 1036 ; stock MUI header separator
    ShowWindow $7 ${SW_HIDE}
    !insertmacro CoRubyPlace $mui.Header.Text 38 13 170 13 ${CORUBY_LAYOUT_FLAGS}
    !insertmacro CoRubyPlace $mui.Header.SubText 38 26 170 18 ${CORUBY_LAYOUT_FLAGS}
    SendMessage $HWNDPARENT ${WM_GETFONT} 0 0 $4
    SendMessage $mui.Header.Text ${WM_SETFONT} $4 0
    SetCtlColors $mui.Header.Text "" ""
    SetCtlColors $mui.Header.SubText "" ""

    ; Resource 103 is the configured NSIS setup icon. Windows owns the shared handle.
    !insertmacro CoRubyDialogRect 12 10 17 17
    System::Call 'kernel32::GetModuleHandleW(p 0) p .r4'
    System::Call 'user32::LoadImageW(p r4, p 103, i ${IMAGE_ICON}, i r2, i r2, i ${LR_SHARED}) p .r5'
    System::Call 'user32::CreateWindowExW(i 0, w "STATIC", p 0, i ${CORUBY_ICON_STYLE}, i r0, i r1, i r2, i r2, p $HWNDPARENT, p 0, p r4, p 0) p .r6'
    SendMessage $6 ${STM_SETICON} $5 0

    ; NSIS positions new pages at the location of this placeholder.
    GetDlgItem $7 $HWNDPARENT 1018
    !insertmacro CoRubyPlace $7 12 45 196 10 ${CORUBY_LAYOUT_FLAGS}
    System::Store "L"
  FunctionEnd

  Function CoRubyShowProgress
    System::Store "S"
    ${NSD_SetText} $mui.Header.Text "Installing CoRuby..."
    ${NSD_SetText} $mui.Header.SubText ""
    ShowWindow $mui.Button.Back ${SW_HIDE}
    ShowWindow $mui.Button.Next ${SW_HIDE}
    ShowWindow $mui.Button.Cancel ${SW_HIDE}
    ShowWindow $mui.InstFilesPage.Text ${SW_HIDE}
    ; Queue the layout on the GUI thread. NSIS updates this bar from actual file progress.
    !insertmacro CoRubyPlace $mui.InstFilesPage 12 45 196 10 ${CORUBY_ASYNC_FLAGS}
    !insertmacro CoRubyPlace $mui.InstFilesPage.ProgressBar 0 0 196 9 ${CORUBY_ASYNC_FLAGS}
    System::Store "L"
  FunctionEnd
!macroend
