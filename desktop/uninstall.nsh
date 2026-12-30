; 個人版の更新分は configure.mjs が各版の一覧で解除。配布物のリスト以外のファイルや空でないフォルダーは残す。
!macro PlainDirectory path
  System::Call 'kernel32::GetFileAttributesW(w "${path}") i.r0'
  IntCmp $0 -1 +3
  IntOp $0 $0 & 0x400
  IntCmp $0 0 +1 blocked blocked
!macroend

!macro CheckBinary path
  !define endCheck "endCheck${__LINE__}"
  IfFileExists "${path}" 0 ${endCheck}
  System::Call 'kernel32::CreateFileW(w "${path}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p.r0'
  IntCmp $0 -1 blocked
  System::Call 'kernel32::CloseHandle(p r0)'
  ${endCheck}:
  !undef endCheck
!macroend

!macro CheckVersion tag
  !insertmacro PlainDirectory "$INSTDIR\versions\${tag}"
  !insertmacro PlainDirectory "$INSTDIR\versions\${tag}\dist"
  !insertmacro PlainDirectory "$INSTDIR\versions\${tag}\dist\assets"
  !insertmacro CheckBinary "$INSTDIR\versions\${tag}\node.exe"
!macroend

!macro EmptyVersion tag
  RMDir "$INSTDIR\versions\${tag}\dist\assets"
  RMDir "$INSTDIR\versions\${tag}\dist"
  RMDir "$INSTDIR\versions\${tag}"
!macroend

!include "${PAYLOAD}\..\owned.nsh"

Section "Uninstall"
  StrCmp "$INSTDIR" "${FOLDER}" 0 blocked
  !insertmacro PlainDirectory "$INSTDIR"
  !insertmacro PlainDirectory "$INSTDIR\versions"
  !insertmacro CheckBinary "$INSTDIR\worktree-board.exe"
  !insertmacro CheckBinary "$INSTDIR\worktree-board-bridge.exe"
!ifdef PERSONAL
  !insertmacro CheckVersion "${VERSION}"
!else
  !insertmacro CheckVersion "0.0.1"
  !insertmacro CheckVersion "0.0.2"
!endif
  IfSilent approved
  MessageBox MB_YESNO|MB_DEFBUTTON2 "常駐アプリと連携先の製品を終了しましたか？$\r$\nこのボードのブラウザ許可、追加したままの連携、プログラムとログオン登録を解除します。DB、他の設定、受信箱、控えは残ります。" IDYES approved
  SetErrorLevel 2
  Quit
approved:
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_OPTIONS", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_PATH", p 0)'
!ifdef BINDING
  nsExec::ExecToStack /TIMEOUT=30000 '"$INSTDIR\versions\${VERSION}\node.exe" --disable-warning=ExperimentalWarning "$INSTDIR\versions\${VERSION}\configure.mjs" uninstall'
!else
  nsExec::ExecToStack /TIMEOUT=30000 '"$INSTDIR\versions\0.0.1\node.exe" --disable-warning=ExperimentalWarning "$INSTDIR\versions\0.0.1\configure.mjs" uninstall'
!endif
  Pop $0
  Pop $1
  StrCmp $0 "0" 0 blocked
  SetRegView 64
  ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${LOGON}"
  StrCmp $1 '"$INSTDIR\worktree-board.exe" --logon' 0 +2
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${LOGON}"
  SetOutPath "$TEMP"
  ClearErrors
!ifdef PERSONAL
  !insertmacro RemoveOwned "${VERSION}"
!else
  !insertmacro RemoveOwned "0.0.1"
  !insertmacro RemoveOwned "0.0.2"
!endif
  Delete "$INSTDIR\worktree-board-bridge.exe"
  Delete "$INSTDIR\worktree-board.exe"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\active-version.txt"
!ifdef BINDING
  IfFileExists "$INSTDIR\update.json" 0 +2
  Delete "$INSTDIR\update.json"
!endif
  IfErrors blocked
!ifdef PERSONAL
  !insertmacro EmptyVersion "${VERSION}"
!else
  !insertmacro EmptyVersion "0.0.1"
  !insertmacro EmptyVersion "0.0.2"
!endif
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR\versions"
  RMDir "$INSTDIR"
  SetErrorLevel 0
  Quit
blocked:
  IfSilent +2
  MessageBox MB_OK "常駐アプリと連携中の製品を閉じて、インストール先を確認してください。"
  SetErrorLevel 1
  Quit
SectionEnd
