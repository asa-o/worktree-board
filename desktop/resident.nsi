Unicode true
RequestExecutionLevel user
Name "Worktree Board 試験版"
OutFile "${DEST}\BoardProbe-x64.exe"
InstallDir "$LOCALAPPDATA\Worktree Board W1"
SetCompressor /SOLID zlib
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Worktree Board Probe"
VIAddVersionKey "FileDescription" "Worktree Board 試験版"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Worktree Board"

Section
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
