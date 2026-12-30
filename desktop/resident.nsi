Unicode true
RequestExecutionLevel user
!ifdef PERSONAL
!define PRODUCT "Worktree Board"
!define TITLE "Worktree Board"
!define CHANNEL "personal"
!define FOLDER "$LOCALAPPDATA\Programs\Worktree Board"
!define LOGON "WorktreeBoard"
!else
!define PRODUCT "Worktree Board Probe"
!define TITLE "Worktree Board 試験版"
!define CHANNEL "test"
!define FOLDER "$LOCALAPPDATA\Worktree Board W1"
!define LOGON "WorktreeBoardW1"
!endif
Name "${TITLE}"
!ifdef BINDING
AutoCloseWindow true
OutFile "${DEST}\WorktreeBoard-x64-setup.exe"
VIAddVersionKey "Comments" "${CHANNEL}-x64-${BINDING}"
!include "FileFunc.nsh"
!else
OutFile "${DEST}\BoardProbe-x64.exe"
!endif
InstallDir "${FOLDER}"
SetCompressor /SOLID zlib
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "FileDescription" "${TITLE}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Worktree Board"

Section
!ifdef BINDING
  StrCmp "$INSTDIR" "${FOLDER}" 0 failed
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\WorktreeBoardInstaller") p.r0 ?e'
  Pop $1
  StrCmp $0 0 failed
  StrCmp $1 0 +2
  Goto failed
  ${GetParameters} $1
  StrCmp $1 "/UPDATE" update
  StrCmp $1 "/S /UPDATE" update
  Goto initial
update:
  ; 常駐側が起動検査を終えるまで、連携先・起動先は旧版のままとする。
  IfFileExists "$INSTDIR\active-version.txt" 0 failed
  IfFileExists "$INSTDIR\versions\${VERSION}\*.*" failed
  IfFileExists "$INSTDIR\versions\${VERSION}.new\*.*" failed
  SetOutPath "$INSTDIR\versions\${VERSION}.new"
  IfErrors failed
  File /r "${PAYLOAD}\*.*"
!ifdef PERSONAL
  File "${PAYLOAD}\..\owned.json"
!endif
  IfErrors failed
  SetOutPath "$INSTDIR"
  Rename "$INSTDIR\versions\${VERSION}.new" "$INSTDIR\versions\${VERSION}"
  IfErrors failed
  Goto done
initial:
!endif
  IfFileExists "$INSTDIR\*.*" failed
  SetOutPath "$INSTDIR\versions\${VERSION}"
  IfErrors failed
  File /r "${PAYLOAD}\*.*"
  IfErrors failed
  SetOutPath "$INSTDIR"
  File "${PAYLOAD}\..\WebView2Loader.dll"
  File "${PAYLOAD}\..\worktree-board.exe"
  IfErrors failed
!ifdef INTEGRATION
  File "${PAYLOAD}\..\worktree-board-bridge.exe"
  IfErrors failed
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  IfErrors failed
  FileOpen $0 "$INSTDIR\active-version.txt" w
  IfErrors failed
  FileWrite $0 "${VERSION}"
  FileClose $0
  IfErrors failed
!endif
  IfSilent done
  Exec '"$INSTDIR\worktree-board.exe" --setup'
done:
  SetErrorLevel 0
  Quit
failed:
  SetErrorLevel 1
  Quit
SectionEnd

!ifdef INTEGRATION
!include "uninstall.nsh"
!endif
