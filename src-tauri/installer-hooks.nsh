!macro NSIS_HOOK_PREFINISHPAGE
  ; Tauri は「デスクトップショートカットを作成する」に NSIS の README 用チェック欄を使う。
  !define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
!macroend
