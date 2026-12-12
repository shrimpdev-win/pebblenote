; Tauri includes this file before declaring MUI pages. Keep presentation here
; so the upstream install, update, WebView2 and uninstall logic stays current.
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP_STRETCH FitControl
!define MUI_HEADERIMAGE_UNBITMAP_STRETCH FitControl
!define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH FitControl
!define MUI_UNWELCOMEFINISHPAGE_BITMAP_STRETCH FitControl
!define MUI_TEXTCOLOR "1B1B1F"
!define MUI_WELCOMEPAGE_TITLE "$(PebbleWelcomeTitle)"
!define MUI_WELCOMEPAGE_TEXT "$(PebbleWelcomeText)"
; Keep finish copy short enough for MUI's 40u body above the two checkboxes.
!define MUI_FINISHPAGE_TITLE "$(PebbleFinishTitle)"
!define MUI_FINISHPAGE_TEXT "$(PebbleFinishText)"

; Language IDs are used because Tauri loads MUI_LANGUAGE after this include.
SetFont /LANG=1042 "맑은 고딕" 9
SetFont /LANG=1033 "Segoe UI" 9
LangString PebbleWelcomeTitle 1042 "작은 생각을 모으는 공간,$\r$\nPebbleNote"
LangString PebbleWelcomeText 1042 "떠오른 생각은 바탕화면 메모에,$\r$\n복사한 글과 이미지는 클립보드 기록에.$\r$\n필요할 때 다시 꺼내 쓰세요.$\r$\n$\r$\n메모와 기록은 이 PC에 저장됩니다.$\r$\n처음 실행할 때 기록 시작 여부와$\r$\n자동 실행을 설정할 수 있습니다.$\r$\n$\r$\n[다음]을 눌러 설치를 시작하세요."
LangString PebbleFinishTitle 1042 "PebbleNote가$\r$\n준비되었습니다"
LangString PebbleFinishText 1042 "실행 후 작업 표시줄의 트레이에서$\r$\nPebbleNote를 찾아보세요.$\r$\n$\r$\n[마침]을 누르면 설치 창이 닫힙니다."

LangString PebbleWelcomeTitle 1033 "A home for little ideas.$\r$\nPebbleNote"
LangString PebbleWelcomeText 1033 "Keep ideas on desktop notes.$\r$\nFind copied text and images in your clipboard history.$\r$\n$\r$\nYour notes and history stay on this PC.$\r$\nOn first launch, choose when to start recording and whether to launch at sign-in.$\r$\n$\r$\nClick Next to get started."
LangString PebbleFinishTitle 1033 "PebbleNote is ready"
LangString PebbleFinishText 1033 "After launch, find PebbleNote in the system tray on your taskbar.$\r$\n$\r$\nClick Finish to close setup."

; PebbleNote keeps notes, clipboard history, images and backups in %APPDATA%\PebbleNote,
; not under the bundle identifier that the default uninstaller removes (PRD-0.2 E-02).
; Same condition as the template: only when the user ticked "delete app data", never on update.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    RmDir /r "$APPDATA\PebbleNote"
    RmDir /r "$TEMP\PebbleNote"
  ${EndIf}
!macroend
