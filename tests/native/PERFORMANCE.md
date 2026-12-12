# 실제 Tauri/WebView2 성능 측정

PRD §5의 목표를 유지한다: WebView2 포함 idle 120 MB, 메모 10개 400 MB,
단축키→표시 100 ms, clipboard 변경→DB 저장 200 ms, 검색 50 ms,
로그인→트레이 표시 2초. MB는 보수적으로 decimal bytes(1 MB = 1,000,000 bytes)로 비교한다.
이 파일과 러너의 존재는 실제 측정 통과 증거가 아니다.

## 실행 책임과 격리

- 앱 빌드·시작·종료·OS 키 입력·clipboard fixture 쓰기는 루트의 native launcher가 관리한다.
- 다른 UI 에이전트와 GUI 작업을 동시에 실행하지 않는다. `search` 단계는 독점 예약이 필요하다.
- `performance.mjs`는 앱을 시작/종료하지 않고 기존 네이티브 WebView2의 CDP에 연결한다.
  실제 Tauri `app_info`와 feature 전용 `validation_control status`로 프로필을 재확인한다.
- `.pebblenote-validation` 표식, 프로필 아래 `dataDir`, bootstrap `capturePaused=true`가 필수다.
  실제 사용자 DB·clipboard 값을 fixture로 읽지 않는다. 합성 자료만 쓴다.
- productName/identifier를 분리한 `native-validation` release 빌드를 사용한다.
  CDP·trace 계측과 일반 release의 차이는 결과에 기록한다. 로그인 세션은 임의로 재시작하지 않는다.

## 합성 프로필

```powershell
python tests/native/performance-fixture.py --profile-root test-results/native/perf-empty --scenario empty
python tests/native/performance-fixture.py --profile-root test-results/native/perf-ten --scenario ten-notes
python tests/native/performance-fixture.py --profile-root test-results/native/perf-large --scenario large
```

프로필은 새 경로 또는 빈 폴더여야 한다. 기존 DB를 열어 수정하는 기능은 없다.
`large`는 클립·메모 각 10,000개, `large-ten-notes`는 같은 자료에서 메모 10개를 표시한다.
`ten-notes`는 10개 합성 텍스트 메모만 표시하며 본문/문서 크기는 manifest에 기록한다.
모든 시나리오는 실제 migration과 FTS trigger를 사용하고 `ANALYZE`를 실행하지 않는다.
capture용 79-byte 텍스트, 64 KiB 텍스트, 1920×1080 PNG/DIB와 해시·크기를
`performance-fixture.json`에 남긴다. PNG와 DIB는 같은 RGBA 픽셀이다.
앱을 처음 실행하기 전에 `performance-fixture-check.py <profile...> --output docs/evidence/ar11-native-fixtures.json`으로
DB를 read-only로 열어 integrity/schema/count/FTS·짧은 검색 fallback을 확인하고 이미지 CRC/픽셀/해시를 독립 대조한다.
이는 fixture 정합성 검증이며 앱 성능 통과가 아니다.

## 설정과 단계

```json
{
  "runId": "win10-empty-release-01",
  "exe": "C:/absolute/path/PebbleNote Validation.exe",
  "profileRoot": "C:/absolute/path/test-results/native/perf-empty",
  "dataDir": "C:/absolute/path/test-results/native/perf-empty/appdata/PebbleNote",
  "cdpPort": 9222,
  "env": {},
  "releaseOptimization": "opt-level=3, lto=true, codegen-units=1; native-validation feature",
  "sourceManifest": "docs/evidence/source-manifest.json",
  "externalTraceFile": "C:/absolute/path/test-results/native/perf-empty/input-trace.jsonl"
}
```

`externalTraceFile`와 `sourceManifest`는 선택 항목이다. 실제 exe 경로·해시는 결과에 기록한다.
launcher는 `APPDATA=<profile>/appdata`, `WEBVIEW2_USER_DATA_FOLDER=<profile>/webview`와
CDP 포트를 설정한다. 표식 내용은 `PebbleNote native validation\n`이다.

```powershell
node tests/native/performance.mjs --config test-results/native/config.json --phase inspect
node tests/native/performance.mjs --config test-results/native/config.json --phase memory --memory-kind idle
node tests/native/performance.mjs --config test-results/native/config.json --phase memory --memory-kind ten-notes
node tests/native/performance.mjs --config test-results/native/config.json --phase ipc
node tests/native/performance.mjs --config test-results/native/config.json --phase search
node tests/native/performance.mjs --config test-results/native/config.json --phase trace
```

idle은 스티커 0개·모든 창 숨김, ten-notes는 실제 표시 스티커 정확히 10개를 검사한다.
15초 안정화 뒤 1초 간격 30회가 기본이며 `--settle-ms`, `--samples`, `--interval-ms`로
실험 조건을 명시할 수 있다. 메모리 채집과 지연 측정은 동시에 실행하지 않는다.
결과는 `docs/evidence/ar11-native-<runId>-<phase>.json`에 기록한다.

## 메모리와 시계 정의

### 시작 초기 구간 포함

기존 `performance.mjs --phase memory`는 CDP 연결·복원 대기·settle과 PowerShell 초기화 **이후**에 채집한다. `--settle-ms 0`만으로 앱 시작 초기 구간을 포함하지 못한다. 초기 관측에는 새 raw 프로필의 launcher config에 `rawCdpOnly: true`, `expectedExeSha256`, `sourceManifest`와 `startupMemory: { "samples": 60, "intervalMs": 1000 }`를 넣고 `node tests/native/launch-raw.mjs CONFIG`를 실행한다.

launcher는 sampler 준비 ACK 후 앱을 시작하고 PID를 즉시 전달하며, 전체 채집이 끝난 뒤 반환한다. `instance.json`의 `startupMemory`는 덮어쓰지 않는 고유 JSON/JSONL/stderr 경로를 제공한다. `complete`는 채집 성공이며 목표 통과는 별도 `acceptance.outcome`으로 확인한다. 0/10장 합성 fixture, 같은 PID/시작 시각, 누락 없는 전체 표본, 구간 내 WebView2 관측과 시작/끝 native 창 상태가 필요하다. 첫 표본 지연이 요청 간격을 넘거나 표본 간격이 요청 간격의 2배를 넘으면 acceptance는 `incomplete`다. 관측 최대값은 그대로 보존한다.

이 구간은 초기 root-only 표본을 포함해 120,000,000/400,000,000 bytes와 비교하며 기존 settle 뒤 측정과 통계를 합치지 않는다. 실제 구간 길이와 간격을 기록하고 보이지 않는 순간 peak까지 측정했다고 주장하지 않는다. 채집 완료 exit 0을 성능 합격으로 해석하지 않는다. 다른 빌드·부하 검사·네이티브 실행과 병행하지 않으며 종료는 확인한 소유 PID와 프로필에 `performance-control.mjs CONFIG PID quit`을 사용한다.

`performance-memory.ps1`은 Toolhelp 부모 PID 그래프에서 root 및 모든 후손을 찾아
WebView2 browser/renderer/GPU/utility를 포함한다. 프로세스별 working set 합계를
주 지표로 사용한다. Windows에서 이 값은 resident working set이며 공유 페이지를
프로세스별로 중복 계상한다. 유일 물리 페이지 수로 표현하지 않는다.
`GetProcessMemoryInfo(PROCESS_MEMORY_COUNTERS_EX)`의 `WorkingSetSize`와 `PrivateUsage`를
직접 읽으며, 각각 기존 `WorkingSet64`와 전용 commit(`PrivateMemorySize64`)의 의미를 유지한다.
시작 시각은 같은 프로세스 handle의 `GetProcessTimes`로 읽어 PID 재사용을 검사한다.
반복적인 `Get-Process`/`Refresh`의 전수 조회나 WMI provider 초기화는 사용하지 않는다.
전용 working set은 `GetProcessMemoryInfo(PROCESS_MEMORY_COUNTERS_EX2)`가 지원되면 그대로 읽는다.
EX2에는 Windows 10/11 22H2와 **2023년 9월 누적 업데이트**가 필요하다.
미지원이면 소유 트리의 해당 PID에만 `QueryWorkingSet`을 호출하여 `Shared` 비트가 0인
현재 resident 페이지 수에 OS 페이지 크기를 곱한다. `ShareCount == 1`이나 commit을 대신 세지 않는다.
버퍼 부족(`ERROR_BAD_LENGTH`)은 필요한 항목 수로 최대 4회, 128 MiB 버퍼 한도 안에서 재시도한다.
프로세스별 `privateWorkingSetMethod`, `privateWorkingSetEx2Error`, `privateWorkingSetError`로
성공한 수집 경로와 원래 EX2 실패를 구별한다. 권한·프로세스 종료·버퍼 한도 등으로 최종 실패하면
null과 Win32 오류를 남기며, 프로세스 누락이 있으면 private working set 합계도 null로 둔다.
이 값은 공유 페이지를 제외하므로 앱의 전체 resident footprint 대신 사용하지 않는다.
정의와 지원 범위는 Microsoft의 [EX/commit](https://learn.microsoft.com/en-us/windows/win32/api/psapi/ns-psapi-process_memory_counters_ex),
[EX2](https://learn.microsoft.com/en-us/windows/win32/api/psapi/ns-psapi-process_memory_counters_ex2),
[QueryWorkingSet](https://learn.microsoft.com/en-us/windows/win32/api/psapi/nf-psapi-queryworkingset),
[Shared 비트](https://learn.microsoft.com/en-us/windows/win32/api/psapi/ns-psapi-psapi_working_set_block)를 따른다.
샘플별 프로세스 목록·소요 시간·종료로 읽지 못한 PID를 보존하며 누락된 표본은 완전한 통과로 세지 않는다.

지연은 공통 Windows QPC의 `qpcTicks`/`qpcFrequency` 차이를 사용한다.
서로 다른 프로세스의 `Instant::elapsed`를 직접 빼지 않는다. 외부 합성 writer/키 입력 기록 예:

```json
{"event":"clipboard_written","trial":1,"fixture":"capture-text.txt","clipId":10001,"qpcTicks":"12345678900","qpcFrequency":"10000000"}
{"event":"hotkey_sent","trial":1,"qpcTicks":"12355678900","qpcFrequency":"10000000"}
```

예시 시계 값은 설명용이며 결과 파일에 사용하지 않는다. clipboard 시각은 쓰기 공개 경계에서
기록하고 해당 합성 fixture의 실제 DB clip ID와 연결한다. 수집 완료 trace는 파생 이미지 작업
뒤 UI event가 아니라 `ingest_db_commit`을 사용한다. 반복 입력이 같은 ID를 재사용하면 시간 이후
첫 commit과 연결한다. 루트가 작성한 `validation_control trace`의 원본도 함께 보존한다.

## 수용 판단의 한계

- 메모리는 표본의 최대값으로 목표와 비교하며 표본·데이터 범위 밖의 보장을 주장하지 않는다.
- `ipc`는 실제 WebView2↔Rust IPC와 DB 반환이다. UI debounce·렌더를 포함하지 않으므로
  단독으로 검색 수용 기준을 PASS 처리하지 않는다.
- `search`는 실제 표시 WebView2에서 input→debounce→IPC→두 rAF를 기록한다.
  input부터의 값과 IPC dispatch부터의 값을 모두 보존한다. 두 rAF는 프레임 스케줄링 경계이며
  물리 화면 픽셀을 촬영한 표시 시각은 아니다.
- `process_entry→tray_ready`는 프로세스 내부 시작 진단이다. 로그인·autostart 대기와
  Explorer의 실제 트레이 표시를 제외하므로 로그인 목표를 통과 처리하지 않는다.
- `flyout_show_begin→flyout_visible`는 직접 호출 진단이다. 외부 `hotkey_sent`가 있어야
  실제 단축키 경로를 측정하며, native visibility와 첫 페인트 경계도 구분한다.
- 타 OS·Win11 VM이 없으면 Win10 결과로 대신 통과 처리하지 않는다. cold는 OS cache를
  비운 경우에만 표기하며 새 프로필만으로 cold라고 부르지 않는다.
- WebView2 Low 정책은 즉시 메모리를 회수한다는 보장이 없다. `webview_memory_target`
  성공 시각과 첫/각 메모리 표본 시각을 대조한다. runner의 15초 settle 외에 앱 실행부터
  runner 시작까지 걸린 시간도 기록하며, 이미 회수된 뒤 시작한 표본을 시작 직후의 보장으로 쓰지 않는다.
- `finalFlyoutDocumentVisibility`는 측정이 끝난 뒤 읽는다. native HWND가 숨겨져 있어도
  `document.visibilityState`는 다를 수 있으므로 두 상태를 같은 것으로 가정하지 않는다.

## 최대 픽셀·문서 IPC burst

`performance-burst-fixture.py --profile-root <새 폴더>`는 숨김 메모 1개와 8000×4000 RGBA
PNG 2개를 만든다. 각 이미지는 정확히 32 MP / 디코드 128,000,000 bytes이며 반복 synthetic
행을 압축한 629,120 bytes PNG다. **50 MiB encoded 입력 상한 자체를 채우는 검증은 아니다.**
일반 fixture/메모리/검색 프로필과 별도로 생성하고 같은 최종 실행 파일로 실행한다.

`node tests/native/performance-burst.mjs <config.json>`은 실제 `blob_put` raw-byte 요청 2개와
정확히 4 MiB doc의 `note_save` 요청을 모두 제출한 뒤 응답을 기다린다. text/Markdown은 각각
4 MiB에서 JSON 구조 길이를 뺀 크기다. backend의 storage mutex는 작업을 직렬화할 수 있으며
이를 디코더 2개 병렬 실행으로 표현하지 않는다. 반환 pixel hash와 저장 문서의 readback을 검증한다.

실제 앱+모든 WebView2 자식의 RSS/private WS/commit을 500 ms 요청 간격으로 120회 채집한다.
첫 표본 이후 작업을 시작하며 작업 종료까지 샘플이 포함됐는지 기록한다. 실제 sampler 소요 시간과
모든 원시 표본을 보존한다. 관측 최대치는 순간 최고값을 놓칠 수 있다. 이 부하 측정에는 별도
idle/메모 10개 임계치를 적용하지 않는다. 클립보드 수집, 보이는 대형 문서의 렌더 비용, 50 MiB
압축 입력 자체의 전송 비용을 대신 검증하지 않는다. OS clipboard와 실제 사용자 데이터 접근은 없다.

## Controller visibility 회귀

`node tests/native/performance-visibility.mjs <10k config.json>`은 기존 memory/IPC/search
성능 표본을 모두 얻은 **뒤에** 실행한다. 20회 실제 hide/show를 반복해 native HWND 상태와
`document.hidden`/`visibilityState`가 일치하는지 확인하고, 재표시마다 실제 검색의 첫 행을
backend 결과와 대조한다. 이 polling은 기능 확인이며 50/100 ms 지연 판정을 대신하지 않는다.

마지막에는 숨김 중 `sourceExe=native-fixture.exe`인 synthetic 클립 1개만 실제 `clip_delete`로
삭제한다. 재표시 후 최신 첫 행과 이전 행 부재, DB 개수 10000→9999를 확인한다. 따라서 이후
이 프로필은 원래 10k corpus 성능 비교에 다시 사용하지 않는다. 실제 controller 호출 결과와
native show trace를 원시 기록에 포함하며, clipboard API나 실제 사용자 자료는 사용하지 않는다.

## Clipboard 격리 사전 탐지

`performance-station-probe.ps1`은 새 private window station 생성·handle 닫기만 시도한다.
process station 변경·desktop 전환·clipboard 접근은 하지 않는다. WinSta0 안의 별도 desktop은
clipboard를 분리하지 않는다([Microsoft](https://learn.microsoft.com/en-us/windows/win32/winstation/window-stations)).
현재 token에서 생성 실패한 실제 오류는 `docs/evidence/ar11-native-station.json`에 남긴다.
권한/격리 환경이 없으면 수집 지연을 미측정으로 유지하며 기존 station의 clipboard를 읽거나 쓰지 않는다.

## 복원 동시성 진단

일반 제품과 `native-validation` 빌드의 기본 정책은 실제 표면 준비를 기다리며 준비 중인 복원
메모를 최대 2개로 제한한다. 첫 메모 생성, 저장된 z순서, 표시 전 준비, 세대 검사, 전환 중 취소와
flush 계약은 유지한다. 검증 빌드에서만 launcher config의 `env`에
`"PEBBLENOTE_VALIDATION_RESTORE_CONCURRENCY": "legacy"`를 지정하면 이전 150ms 단계 정책을
선택할 수 있다. `"2"` 또는 미지정은 기본 2개 제한이며 다른 값은 경고 후 기본값을 유지한다.
일반 제품은 이 환경 변수를 읽지 않고 JSON trace 코드도 포함하지 않는다.

각 창의 build 완료 후 5초 동안 준비되지 않으면 남은 창은 기존 150ms 정책으로 복원하며
창을 파괴하지 않는다. 검증 빌드는 `restore_candidate_timeout`과 `restore_candidate_fallback`을
남기고 `validCandidate: false`로 판정하므로 동시성 제한이 정상 완료된 성능 결과로 사용하지 않는다. 마지막 창도
준비/소멸 또는 제한 시간까지 확인한다. 이 watchdog은 복원 worker의 준비 대기만 제한하며,
WebView2 controller 생성 API 자체의 내부 대기를 중단하지 않는다.

동일 EXE와 새 합성 프로필로 기본값/명시적 legacy를 각각 실행한다. `validation_control("trace")`를 종료 전에
저장하여 `restore_policy`, `restore_create_begin/end`, `restore_wait_begin/end`, `note_surface_ready`,
`note_surface_visible`, `restore_complete`와 timeout/fallback 부재를 확인한다. 시작 합산 WS 전체 표본,
private WS/commit, 첫·마지막 메모 표시 시간을 보존하고 10개 본문이 정상 로드됐으며 오류 표면이
없음을 별도로 검증한다. 메모리와 표시 시간은 해당 실행 파일에서 새로 측정하며, 이전 선택적
후보 실행의 개선폭이나 400 MB 미달을 새 제품의 결과로 옮겨 쓰지 않는다.

`node tests/native/process-diagnostic.mjs CONFIG`는 새 프로필의 시작 20초 동안 browser CDP의
`SystemInfo.getProcessInfo`와 Target 생성·주소 변경을 기록하는 별도 진단이다. 기존 메모리 sampler를
실행하지 않으며 이 진단의 CPU 누적 초나 시간값을 성능 합격 측정으로 사용하지 않는다. 수집 후에만
page CDP로 PID/프로필/수집 정지 상태와 trace를 확인하고 정상 종료한다. `TargetInfo.pid`는 일부
런타임에서 관찰되는 확장 필드이므로, 누락된 경우 target과 renderer PID를 추정해 연결하지 않는다.

동일 EXE 비교 준비는 `restore-comparison-prepare.py --root <새 비교 폴더> --exe <완료 예정 EXE>
--source-manifest <snapshot JSON> --source-sha256 <확인한 SHA256> --first-port <예약한 첫 포트>`를 쓴다.
앱을 실행하지 않고 baseline/candidate의 새 10장 프로필, 전체 예상 본문과 config를 만든다.
`--modes default baseline`처럼 순서를 명시할 수 있다. baseline은 `legacy`, candidate는 `2`,
default는 환경 변수 미지정이며 실행기는 상속된 값도 제거한다. `expectedExeSha256`은 비워 두며,
빌드가 끝난 뒤 확인한 동일 SHA를 각 config에 넣기 전에는 실행할 수 없다.
Windows의 대소문자 변형도 모두 제거한다. 기본 모드는 `requireAbsentEnv` 계약으로 wrapper와
실제 EXE에 전달하는 환경 객체에서 옵션 부재를 각각 검사하고, 해당 결과를 별도 JSON과 instance에 남긴다.

`node tests/native/restore-comparison.mjs CONFIG --check-only`는 실행 없이 준비 상태를 검사한다.
앱 사용권을 조율한 후 `--check-only`를 빼면 해당 모드 하나만 실행한다. 60표본 수집은 기존
`launch-raw.mjs`와 `performance-memory.ps1`이 담당하며, 메모리 채집 후에만 10개 DOM 본문 전체·제목·
편집 가능·오류 alert 부재와 표면 generation을 확인한다. trace는 같은 실행에서 저장하고, 첫·마지막
visible 시각을 launch epoch에 연결한다. 기본/후보 정책은 trace의 생성·세대별 슬롯 반환을 따라
실제 pending 수를 재구성하여 최대 2개와 최종 0개를 확인하고, timeout/fallback/cancel은 실패로 남긴다.
resident 평균을 구하는 마지막 10개 표본 각각의 완료 시각 이내 trace에서 메모별 최신 요청이
native visible·비활성 상태의 성공한 `refresh`/`low`인지 확인한다. 마지막 표본 직전에만 Low로
바뀌어 앞선 Normal 표본을 가리지 못한다. API/activity 오류, 누락 또는 Normal 잔존은 측정 조건 실패다.
수집 이후 CDP/status 조회로 바뀐 Low가 수집 중 상태를 덮어쓰지 않도록 이후 trace는 이 판정에서 제외한다.
이 판정도 표본 시점의 관측이며 표본 사이 상태를 연속으로 보장하지 않는다.
시작 전과 정상 종료 후 호스트 CPU/가용 메모리를 각각
1초 간격으로 3회 기록한다. host CPU는 앱의 CPU 사용률이나 시작 구간 중 부하 측정이 아니다.
`note_surface_visible`은 native show/focus/refresh 성공 후의 기록 시각이며 실제 픽셀 출력 시각은 아니다.

한 쌍을 먼저 수행하고, 효과가 작거나 표시 시간이 악화되거나 호스트 부하·실행 순서 영향이 의심되면
새 프로필의 역순 한 쌍을 조율한다. OS 파일 캐시는 비우지 않으므로 두 실행의 캐시가 같았다고 주장하지
않는다. `validRun`은 계측·본문·정책 검증 결과이며 기존 400 MB 등 목표의 합격 여부와 구분한다.
