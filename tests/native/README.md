# Windows 네이티브 검증

이 러너들은 실제 Tauri IPC, SQLite, WebView2를 사용한다. `tests/browser`의 모의 IPC 검사와 구분한다.
최신 실행 결과와 남은 조건은 개발 기록과
성능 기록에 연결한다. 러너의 존재만으로 검증 통과를 주장하지 않는다.

## 격리 실행 파일

```powershell
pnpm tauri build --features native-validation --config src-tauri/tauri.validation.conf.json --no-bundle
```

`native-validation`은 기본적으로 꺼져 있으며 일반 제품에는 계측 명령이 등록되지 않는다.
별도 제품명 `PebbleNote Validation`, 실행 파일 `PebbleNoteValidation.exe`, identifier
`com.pebblenote.validation`을 사용한다. 사용자 앱과 프로필을 공유하지 않는다.

실행에 필요한 `PEBBLENOTE_VALIDATION_ROOT`는 절대 경로여야 한다. 아래 파일과 디렉터리를 검사한 뒤에만 앱이 시작한다.

- `.pebblenote-validation`: 정확히 `PebbleNote native validation\n`
- `APPDATA`: 해당 프로필의 `appdata`
- `WEBVIEW2_USER_DATA_FOLDER`: 해당 프로필의 `webview`

검증 빌드는 수집을 일시정지하고 재개 요청도 정지 상태로 유지하며 자동 실행을 끈다. 단축키는 Ctrl+Alt+Shift+F8/F9/F10을 사용한다.
공통 clipboard writer는 실제 clipboard를 열기 전에 오류를 반환한다. IME 회귀가 붙여넣기를 잘못
호출하더라도 사용자 clipboard를 덮어쓰지 않는다. 이 보호 경계에 도달한 결과를 실제 OS 붙여넣기 성공으로 세지 않는다.

`launch.mjs`는 명시한 실행 파일과 새 검증 프로필만 실행하고 CDP에서 프로필·PID·수집 정지 상태를
재확인한다. 실행 파일 SHA256과 `instance.json`을 보존한다. 동일 포트의 기존 인스턴스가 있으면 중단한다.

성능·가시성·실제 OS 입력 관찰은 **`launch-raw.mjs`부터 raw CDP만 사용**한다. Playwright의
CDP 연결은 focus emulation을 자동 적용하므로, 기존 `launch.mjs`/`recovery.mjs` 연결을 거친
프로필을 자연스러운 visibility·focus의 대조군으로 사용하지 않는다. 새 프로필의
`rawCdpOnly: true`, `expectedExeSha256`을 명시하며 실제 결과의 observer/runner hash도 기록한다.
상세 원인은 관찰기 분석을 따른다.

```powershell
python tests/native/performance-fixture.py --profile-root C:/absolute/repo/test-results/native/recovery-new --scenario empty
node tests/native/recovery.mjs --config test-results/native/config.json
```

```powershell
node tests/native/launch-raw.mjs test-results/native/raw-config.json
```

`config.json`에는 절대 경로 `exe`, `profileRoot`, `dataDir`, 정수 `cdpPort`가 필요하다.
복구·geometry 러너는 `expectedExeSha256`, `sourceManifest`, 절대 `evidenceDir`도 필수다.
`sourceManifest`는 빌드 당시 소스 파일 해시·커밋 등을 담은 비어 있지 않은 객체 또는 절대 JSON 파일 경로다.
파일이면 내용과 SHA256을 함께 기록한다. 이 입력은 빌드 실행자가 제공하는 출처 근거이며,
EXE 해시 일치만으로 소스와 바이너리의 관계까지 독립 증명한 것은 아니다.
출력 파일이 이미 있는 evidence 디렉터리는 거부하므로 실행마다 새 경로를 사용한다.
기존 사용자 프로필을 fixture로 사용하지 않는다.
CDP 클라이언트 종료 시 `Browser.close`를 호출하지 않으며, 앱 종료는 실제 저장 수명주기를 거친다.
강제 종료 시에는 러너가 시작하고 경로·PID를 검증한 프로세스와 그 자식만 종료한다.

## 현재 schema 복구 검사 준비

`recovery.mjs`는 앱 시작 전 DB를 `mode=ro`로 열어 현재 schema(`schema.mjs`의 `LATEST_SCHEMA`, 마이그레이션 파일 수), `integrity_check=ok`,
외래 키 오류 없음, clipboard 기록 0개를 확인한다. 종료 뒤 같은 검사를 반복한다.
`performance-fixture.py --scenario empty`가 만든 새 프로필을 사용하며 경로는 저장소
`test-results` 또는 OS 임시 디렉터리 아래여야 한다. 위 `C:/absolute/...`는 실제 저장소 경로로
치환한다. `accessibility.fixture.py`는 클립 2개를
생성하므로 복구 러너의 빈 기록 조건에 맞지 않는다.

```json
{
  "exe": "C:/absolute/build/PebbleNoteValidation.exe",
  "expectedExeSha256": "실제 실행 파일의 64자리 SHA256",
  "sourceManifest": "C:/absolute/build/source-snapshot.json",
  "profileRoot": "C:/absolute/repo/test-results/native/recovery-new",
  "dataDir": "C:/absolute/repo/test-results/native/recovery-new/appdata/PebbleNote",
  "markerFile": "C:/absolute/repo/test-results/native/recovery-new/.pebblenote-validation",
  "cdpPort": 19401,
  "evidenceDir": "C:/absolute/repo/test-results/native/recovery-evidence-new"
}
```

복구 러너는 직접 앱을 시작한다. `launch.mjs`로 먼저 실행했다면 다시 시작하지 말고
`node tests/native/recovery.mjs --config CONFIG.json --attach-pid OWNED_PID`로 넘긴다.
명시한 PID, 실제 validation 프로필·수집 정지 상태를 확인한 뒤에만 검사한다.
EXE 해시는 시작·재연결 시 다시 확인한다. source/runner hash, 시작·종료 DB 상태,
9개 시나리오의 실제 통과·실패를 `ar01-native-results.json`에 남긴다.
강제 종료 직전에도 실제 validation status의 PID·프로필·수집 정지를 재확인한다.
IPC가 응답하지 않으면 추측한 PID를 종료하지 않고 cleanup 오류로 남겨 소유 실행자가 확인한다.
프로세스 조회 권한 오류를 정상 종료로 간주하지 않는다.

현재 9개는 저장 실패·오래된 저장 경합·이미지 재시도/대기·종료 시간초과·다중 창 정상 종료·
checkpoint ACK 이후 강제 종료·정상 백업 복원의 범위다. 손상/구버전/이미지 누락 백업,
복원 중단의 전체 행렬, 색·배경 후보·불투명도 전수 대조, 다른 프로필 ZIP 왕복은 후속 확장 대상이다.
실제 clipboard, 물리 전원 장애, ACK 이전 입력 보존, OS 트레이·키보드 제스처로 확대 해석하지 않는다.

### 추가 DB 백업 행렬

`backup-matrix-fixture.py`로 별도의 새 프로필을 만들고 `backup-matrix.mjs`에 위와 같은
실행 파일·해시·source manifest·프로필·포트·evidence 설정을 전달한다. 기존 복구 프로필을
재사용하지 않는다. 러너는 준비 manifest와 두 합성 메모·이미지 원본·schema를 검사한 뒤에만
실제 `data_backup`/`data_restore`를 호출한다.

```powershell
python tests/native/backup-matrix-fixture.py --profile-root C:/absolute/repo/test-results/native/backup-new
node tests/native/backup-matrix.mjs --config C:/absolute/repo/test-results/native/backup-config.json
```

검사 대상은 손상 후보 거부, 미래 schema 거부, 정상 DB 복원·재시작, 직전 안전 백업 복원,
schema 6 및 9→현재 schema 이관의 6개다. 본문·이미지 해시·색·배경 후보·불투명도와 선택한 전역 설정을 비교한다.
각 단계에서 전체 메모 ID·schema·무결성·외래 키·클립 개수를 재확인한다. 초기 DB는 클립 0개이며,
마지막 v9 후보는 핀·동일 시각·OCR 검색을 검사하는 합성 클립 3개다. 현재 제품의 전체 히스토리·검색은
`last_used_at DESC, id DESC` 순서이며 고정 여부가 새 항목보다 앞서게 하지 않는다. 고정 보호와 고정만 보기는 유지한다.
원본 v9의 기존 2열 고정 우선 인덱스와 조회 결과는 역사적 입력 검사로 남기고, 복원 뒤에는 현재 최근순 인덱스·
전체 클립 응답 및 원본 백업 해시 보존을 확인한다. 고정만 보기에는 고정 행만 담는 별도 최근순 인덱스를 사용한다. 결과는
`native-backup-matrix.json`에 기록하며 러너 작성과 실제 실행 PASS를 구분한다.

이 행렬 자체는 이미지 누락 확인창, 파일 선택이 필요한 ZIP 왕복, 복원 단계 강제 중단을
실행하지 않는다. 이미지 누락과 복원 중단은 아래 별도 러너에서 검증한다. ZIP 왕복은 여전히 `not_run`이다.
DB 백업의 설정 복원은 ZIP 가져오기에서 대상 전역 설정을 유지하는 계약의 검증을 대신하지 않는다.

### 이미지 누락 복원 확인창

같은 fixture helper로 **별도의 새 프로필**을 만든 뒤 `backup-missing-image.mjs --config CONFIG.json`을
실행한다. 합성 PNG 하나를 해당 프로필 안에 잠시 옮기고, 실제 `data_restore`의 Windows 확인창을
`restore-dialog.ps1`로 검사한다. PID·실행 파일 SHA-256·프로세스 생성 시각·HWND 소유·정확한 안내 문구와
선택할 컨트롤 ID를 확인한 뒤에만 `TDM_CLICK_BUTTON`을 보낸다. 이 메시지는 실제 TaskDialog의
버튼 콜백과 반환 경로를 실행한다. IPC 응답이나 제품의 확인 분기를 대체하지 않는다.

현재 Windows 22621에서는 컨트롤이 `Pane`/`CommandButton_1,2`로 노출되고 InvokePattern을
지원하지 않아 공식 TaskDialog 메시지를 사용한다. `Cancel` 뒤 동일 PID·현재 내용 보존·pending/journal
없음을, `Accept` 뒤 새 PID·백업 내용 복원·무결성·다른 이미지 보존을 대조한다. 정상 종료 후 옮긴
합성 PNG를 돌려놓는다. 파일 선택창·전역 마우스/키보드·운영 프로필을 사용하지 않는다.

2026-11-07 두 분기 통과와 앞선 러너 오류는 실행 근거에
모두 보존한다. 실제 버튼 메시지 검증을 물리 입력·화면 낭독기·ZIP 왕복·복원 중단 검사로 확대하지 않는다.

### 복원 단계 중단 검증

`backup-interruption.mjs --config CONFIG.json --stage journal_written|database_replaced`는
`backup-matrix-fixture.py`로 만든 단계별 새 합성 프로필에서만 실행한다. `native-validation`의
명시적 one-shot arm과 32자리 nonce를 등록한 뒤 실제 백업 복원을 요청한다. 제품 코드가 journal을
기록한 직후 또는 pending DB를 교체한 직후 receipt를 동기화하고, 관찰자가 해당 프로세스 handle을
확보할 때까지 최대 15초 기다린다. `restore-fault-exit.ps1`는 실행 파일·SHA·프로필·nonce를 대조하고
handle 확보 후 release 파일을 원자적으로 게시한다. 해당 검증 프로세스가 스스로 `TerminateProcess`를
호출하며 helper는 보유 handle로 실제 종료 코드 137을 확인한다. 임의 시각에 PID를 추측해 종료하지 않는다.

다음 실행은 일반 복구 경로를 사용한다. journal 직후에는 남은 pending 후보를 rollback 후 재시도하고,
교체 직후에는 소비된 후보가 없어 직전 안전 snapshot이 유지되는 현재 동작을 각각 대조한다. 원본 백업·
이미지·복원 전 안전 snapshot·schema/무결성과 pending/journal 정리를 확인한다. 검증 hook·명령은 일반
제품 빌드에 포함되지 않는다. 실제 실행 결과가 나오기 전에는 러너 존재만으로 PASS로 계산하지 않는다.

관찰자를 기다리는 단계 장벽이 있으므로 벽시계상 즉시 종료나 물리 전원 차단, 첫 프로필(기존 DB 없음),
모든 파일시스템 오류의 검증은 아니다. 호출한 종료 코드와 OS handle에서 관찰한 종료 코드는 별도로 남긴다.

### 저장 공간과 메모 저장 동시 관찰

`storage-usage.mjs --config CONFIG --pid OWNED_PID`는 raw launcher로 실행한 새 합성 프로필에만
연결한다. 명시한 20,000개×64 B 파일의 manifest·해시를 먼저 검사한 뒤, `data_storage_usage`
합계와 범주를 확인하며 같은 인스턴스의 메모 저장·재조회 10회를 관찰한다. 파일 사전 검사는
캐시를 준비할 수 있으므로 cold 성능 검사가 아니다. scan IPC가 진행 중일 때 저장 응답이
왔다는 관측을 Rust 작업자 내부 실행 구간이나 실제 클립보드 처리량 검증으로 확대하지 않는다.

## 실제 v9 초기 이관과 검색 검사

`search-upgrade-fixture.py`는 v9 설치의 최초 실행 이관을 새 v10 fixture 검사와 구분한다.
`prepare`는 명시한 이전 source snapshot의 manifest SHA와 generator·마이그레이션 1..9의 SHA를
대조한 뒤 새 프로필에 10,000클립·10,000숨김 메모를 생성한다. 현재 migration 10은 적용하지 않는다.
실제 native 실행 파일이 첫 시작의 `db::open`에서 이관해야 한다. 새 프로필은 이 저장소의
`test-results/native` 아래에 두며, 존재하는 프로필이나 리다이렉트된 경로는 거부한다.

```powershell
python tests/native/search-upgrade-fixture.py prepare --profile-root C:/absolute/repo/test-results/native/search-upgrade-new --historical-source C:/absolute/frozen-v9-source --expected-source-manifest-sha256 HISTORICAL_MANIFEST_SHA --output C:/absolute/repo/test-results/native/search-upgrade-before.json
```

출력된 before JSON의 SHA를 즉시 별도 실행 config의 `expectedUpgradeBeforeSha256`에 고정한다.
config에는 기존 raw launcher의 `exe`, `expectedExeSha256`, `sourceManifest`, `profileRoot`,
`dataDir`, 새 `cdpPort`, `rawCdpOnly: true`와 고유 `runId`를 명시한다. 현재 source manifest SHA도
별도로 기록한다. fixture 생성·검사는 OS 캐시를 준비할 수 있으므로 cold-cache 측정으로 부르지 않는다.
다른 네이티브 검사·빌드가 끝난 뒤 순차로 실행한다.

```powershell
node tests/native/launch-raw.mjs CONFIG.json
node tests/native/performance-control.mjs CONFIG.json OWNED_PID show_flyout
node tests/native/performance-search-event.mjs CONFIG.json
node tests/native/performance-control.mjs CONFIG.json OWNED_PID quit
python tests/native/search-upgrade-fixture.py verify --profile-root C:/absolute/repo/test-results/native/search-upgrade-new --before C:/absolute/repo/test-results/native/search-upgrade-before.json --expected-before-sha256 PINNED_BEFORE_SHA --current-source C:/absolute/frozen-v10-build-source --expected-source-manifest-sha256 CURRENT_MANIFEST_SHA --output C:/absolute/repo/test-results/native/search-upgrade-after.json
```

`OWNED_PID`는 launcher가 실제 PID·프로필·EXE SHA를 확인해 쓴 `instance.json` 값이다. 검색은
기존 20표본·50ms 기준과 raw CDP 관찰기를 그대로 사용한다. 실패 시에도 소유 상태를 확인해
정상 종료하고 오류를 보존한다. 강제 종료하거나 다른 앱을 종료해 측정을 정리하지 않는다.
시작과 첫 검색 사이에 전체 DB 검사를 넣지 않는다. 전체 대조는 종료·CDP 포트 폐쇄 확인 뒤에 한다.

`verify`는 before SHA를 먼저 검증하고 DB를 읽기 전용 일관 snapshot으로 읽는다. 모든
clips/notes/note_blobs 열(시간 포함), 기존 settings 원문, FTS ID, 정확한 sqlite_master SQL,
세 열 DESC 인덱스를 대조한다. 검증용 단축키·flyout geometry의 알려진 신규 설정은 별도 기록하며
기존 값 변경은 허용하지 않는다. 이 helper 자체는 실행 파일이 이관했다는 증명이 아니다.
실제 EXE SHA·source manifest·launch/instance·검색 native trace·정상 종료 자료와 before/after를
묶어야 최초 native 이관 결과가 된다. 일반 사용자 프로필이나 clipboard는 사용하지 않는다.

## 실제 창 geometry 검사 준비

`geometry.mjs`는 새 앱을 시작하지 않는다. `accessibility.fixture.py`로 새 현재 schema 프로필을
만들고, 앱을 실행하기 전에 합성 메모 두 개의 저장 크기를 서로 다르게 준비한다.
예를 들어 manifest의 두 note ID에 260×240과 420×320을 저장한다. 실제 입력 ID와 크기는
config의 `geometryNotes`에 명시하며 러너가 DB/IPC의 값과 대조한다.
사용자 프로필이나 과거 ignored `prepare_native.py`의 고정 경로를 재사용하지 않는다.

공통 config에 `rawCdpOnly: true`, 절대 `buildConfig`(사용한 Tauri validation 설정),
`geometryNotes: [{"id":1,"width":260,"height":240},{"id":2,"width":420,"height":320}]`를 추가한다.
`markerFile`은 geometry에서는 사용하지 않으며 프로필의 정해진 marker를 직접 검사한다.
`accessibility-fixture.json`의 합성 여부·노트 ID·schema, 실제 DB integrity/FK/행 수,
`instance.json`의 raw observer·PID·EXE 해시·프로필·포트를 모두 확인한다.

```powershell
node tests/native/launch-raw.mjs test-results/native/geometry-config.json
node tests/native/geometry.mjs --config test-results/native/geometry-config.json --pid OWNED_PID
```

기본 13개는 두 저장 크기의 생성, 종이 불투명도 100/50/0/100, 숨김/재표시·창 재사용·재생성이다.
실제 native inner/outer 크기 차이 0, renderer surface/viewport, 저장 크기 복원·유지를 확인한다.
DPI 반올림은 논리 크기 비교에서 물리 1 px 이내로 허용하며 원시 크기·scale도 남긴다.
끝나면 확인된 PID에 정상 종료만 요청하고 결과를 `native-geometry.json`에 기록한다.
소유권 확인에 실패하면 quit/kill을 보내지 않는다. 정상 종료 실패도 검사 실패이며 강제 종료하지 않는다.

프로그램 resize는 기본 미실시다. 별도 validation 전용 capability에
`core:window:allow-set-size`를 허용한 빌드를 준비한 경우에만 config에
`programmaticResize: {"note":[340,300],"flyout":[420,480]}`를 명시한다.
표준 제품 권한은 바꾸지 않으며 실행한 resize 수를 결과에 따로 기록한다.
어떤 경우에도 물리 마우스 resize/hit testing, compositor 픽셀·스크린샷,
Windows 11·다른 모니터·혼합 DPI 실기를 이 결과로 대신하지 않는다.

## 검사 경계

| 러너 | 실제 검사 | 구분해야 하는 한계 |
|---|---|---|
| `recovery.mjs` | 실제 저장·창 생성·닫기·종료·DB 오류·blob 파일 오류·강제 종료·복원 재시작 | 입력은 DOM 합성, 지연은 실제 transport 앞에서 제어. OS clipboard·물리 전원 장애는 검사하지 않음 |
| `geometry.mjs` | 소유 raw-CDP validation 창의 실제 크기·저장 크기·불투명도·숨김/재생성 | 기본 13개. 물리 resize·hit testing·픽셀·Win11/혼합 DPI를 대신하지 않음 |
| `performance.mjs` | WebView2를 포함한 프로세스 메모리, 실제 IPC/DB, 표시된 검색 UI와 trace | 자세한 조건은 [PERFORMANCE.md](PERFORMANCE.md). 물리 화면 표시와 로그인 경계 구분 |
| `accessibility.mjs` | 실제 앱의 이벤트·접근성 트리 관측 | OS 키 입력은 별도 GUI 실행. 합성 composition이나 접근성 트리만으로 실제 IME·음성 판독을 통과 처리하지 않음 |
| `source-snapshot.py` | tracked + untracked 비무시 파일을 새 디렉터리에 복사하고 해시 기록 | 미커밋 소스 복사본. 원격 CI 실행이나 Git checkout으로 표현하지 않음 |

네이티브 앱과 GUI 입력은 한 실행자만 소유한다. 성능 측정 중에는 빌드·다른 부하 검사를 병행하지 않는다.
실제 사용자 앱을 종료하거나 DB·clipboard를 읽지 않는다. Windows 11, 별도 clipboard 세션, 원격 CI가
필요한 검증은 해당 환경이 준비된 뒤 실행하며 Windows 10 또는 모의 입력 결과로 대체하지 않는다.

2026-10-20 GUI 도구의 physical Escape 중단 신호 뒤 화면 조작을 중지하고 임시 언어·검증 앱을
정리했다. 실기·원복 기록에 남은 범위가 있다.
`performance-search-event.mjs`는 polling 없는 후속 관찰용이며 문법 검사만 수행했다.
실제 foreground 확인이 필요한 이 검사와 추가 GUI 실기는 사용자 재개 뒤 실행한다.
