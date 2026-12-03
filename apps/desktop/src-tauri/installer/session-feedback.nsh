; Session feedback shares the installed CoRuby notification identity with calendar reminders.
!define CORUBY_FEEDBACK_SCHEME "Software\Classes\coruby-feedback"

!macro CoRubyRegisterSessionFeedback
  WriteRegStr SHCTX "${CORUBY_FEEDBACK_SCHEME}" "" "URL:CoRuby session feedback"
  WriteRegStr SHCTX "${CORUBY_FEEDBACK_SCHEME}" "URL Protocol" ""
  WriteRegStr SHCTX "${CORUBY_FEEDBACK_SCHEME}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" --background "%1"'
!macroend

!macro CoRubyUnregisterSessionFeedback
  ReadRegStr $0 SHCTX "${CORUBY_FEEDBACK_SCHEME}\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" --background "%1"'
    DeleteRegKey SHCTX "${CORUBY_FEEDBACK_SCHEME}"
  ${EndIf}
!macroend
