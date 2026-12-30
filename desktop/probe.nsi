Unicode true
RequestExecutionLevel user
Name "Worktree Board 試験版"
OutFile "${DEST}\BoardProbe-x64.exe"
!ifdef INTEGRATION
InstallDir "$LOCALAPPDATA\Worktree Board W1\versions"
!else
InstallDir "$LOCALAPPDATA\Worktree Board 試験\versions"
!endif
SetCompressor /SOLID lzma
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Worktree Board Probe"
VIAddVersionKey "FileDescription" "Worktree Board 試験版"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Worktree Board"

Section
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\WorktreeBoardW0Installer") p.r0 ?e'
  Pop $1
  StrCmp $0 0 failed
  StrCmp $1 0 +2
  Goto failed
  IfFileExists "$INSTDIR\${VERSION}\*.*" failed
  SetOutPath "$INSTDIR\${VERSION}.new"
  IfErrors failed
  File /r "${PAYLOAD}\*.*"
  IfErrors failed
  ; 試験用。展開済みで切り替え前の時点を VM から観測できるようにする。
  IfFileExists "$INSTDIR\pause" 0 commit
  FileOpen $2 "$INSTDIR\checkpoint" w
  FileClose $2
  Sleep 30000
  Goto failed
commit:
  SetOutPath "$INSTDIR"
  Rename "$INSTDIR\${VERSION}.new" "$INSTDIR\${VERSION}"
  IfErrors failed
  SetErrorLevel 0
  Quit
failed:
  SetErrorLevel 1
  Quit
SectionEnd
