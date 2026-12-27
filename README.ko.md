<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" height="96" alt="페블노트 아이콘">

# 페블노트 (PebbleNote)

Windows용 클립보드 기록 + 바탕화면 메모. 모든 자료는 내 PC에만 저장합니다.

[![다운로드 — shrimpdev.win](https://img.shields.io/badge/Download-shrimpdev.win-2563eb?style=for-the-badge)](https://shrimpdev.win/ko/programs/pebblenote/)

[![Checks](https://github.com/shrimpdev-win/pebblenote/actions/workflows/check.yml/badge.svg)](https://github.com/shrimpdev-win/pebblenote/actions/workflows/check.yml)
[![License: GPL-3.0-only](https://img.shields.io/badge/License-GPL--3.0--only-blue.svg)](LICENSE)
[![Version 0.6.0](https://img.shields.io/badge/version-0.6.0-blue.svg)](https://shrimpdev.win/ko/programs/pebblenote/)
![Stack](https://img.shields.io/badge/stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Rust-orange.svg)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011%20x64-lightgrey.svg)
![Languages](https://img.shields.io/badge/UI-Korean%20%C2%B7%20English%20%C2%B7%20Japanese%20%C2%B7%20Chinese-informational.svg)

**[공식 사이트 및 Windows 다운로드 (shrimpdev.win)](https://shrimpdev.win/ko/programs/pebblenote/)**

[English](README.md) | **한국어**

</div>

![페블노트로 만든 메모](docs/screenshots/desktop.png)

페블노트는 Windows 트레이에 머무르는 프로그램입니다. 복사한 글·그림·링크를 모아 두고 검색해서 다시 붙여넣고, 메모를 화면 위나 바탕화면에 붙여 둡니다. 계정, 동기화, 사용 통계 수집이 없습니다.

## 주요 기능

- **클립보드 기록 및 태그** (`Ctrl+Shift+V`): 텍스트·링크·색상·코드·이미지·파일 경로를 복사하는 대로 기록합니다. 입력하는 즉시 검색하고, 한 줄 아이콘 필터 바(태그 아이콘·고정만 보기 스위치·다중 선택 아이콘)와 창 옆에 열리는 **태그 필터·관리 팝업**·**다중 선택 일괄 작업 팝업**으로 목록을 가리지 않고 분류·고정·일괄 태그·ZIP 다운로드·삭제합니다. 삭제는 5초 안에 되돌릴 수 있습니다.
- **앱별 규칙 (기록 제외·자동 태그)**: 실행 중인 앱·최근 기록된 앱·`.exe`/`.lnk` 찾아보기 또는 클립 카드 우클릭으로 앱을 등록합니다. 비밀번호 관리자 등은 **기록 안 함**을 켜서 제외하고, 업무·참고용 앱은 복사할 때마다 원하는 **자동 태그**가 붙도록 설정할 수 있습니다.
- **화면 캡처**: `Win+Shift+S`·`PrtSc` 캡처를 이미지로 보관하고 미리 봅니다. 이미지 속 글자를 검색하고 복사합니다(Windows 내장 글자 인식, 기기 안에서 처리).
- **메모 및 편집 잠금** (`Ctrl+Shift+N`): 테두리 없는 메모 창 여러 장. 제목, 서식(체크리스트·형광펜·글자 색·글꼴·크기), Markdown 입력, 이미지, 실수 편집을 막아 주는 **편집 잠금 모드**(체크리스트는 잠근 채로 체크 가능, 더블클릭으로 해제), `Alt+F4` 실수 숨김 방지를 제공합니다. 위치와 크기를 기억합니다.
- **메모마다 설정 버튼 하나**: 메모 옆에 열리는 설정 판에서 모양(종이 색, 배경 이미지·GIF, 종이 진하기), 놓는 곳(보통·항상 위·바탕화면), 할 일을 한 번에 봅니다.
- **바탕화면에 붙이기**: 메모를 다른 창들 뒤, 바탕화면 위에 붙여 두고 파일·폴더·바로가기를 아이콘으로 올려 눌러서 엽니다.
- **메모끼리 자석처럼 붙기**: 메모를 옮기거나 크기를 바꿀 때 서로의 가장자리에 맞춰 붙습니다. 설정에서 끌 수 있습니다.
- **메모 보관함**: 모든 메모를 검색하고, 숨긴 메모를 다시 열고, 삭제한 메모를 30일 휴지통에서 되살립니다.
- **유연한 단축키와 개인정보 보호**: 전역 단축키를 바꾸거나 **해제**(`지정 안 함`)할 수 있으며, 비밀번호 관리자의 "기록 제외" 표시, 앱별 규칙, 일시정지, 보관 기간과 개수 제한을 제공합니다.
- **백업·내보내기와 선택형 업데이트 확인**: 하루 한 번 자동 백업(최근 7개 보관), 복원, zip 내보내기·가져오기(Markdown + 이미지), 수동 또는 선택형 자동 업데이트 확인(기본 꺼짐, 클립보드 창에 조용한 아이콘 안내, 자동 다운로드·설치 없음).
- **5개 언어**: 한국어, English, 日本語, 简体中文, 繁體中文.

![태그 필터 팝업과 클립보드 기록 화면](docs/screenshots/clipboard.png)

![메모와 설정 판](docs/screenshots/decorate.png)

## 다운로드 및 설치

설치 파일은 공식 사이트에서 받습니다.

- 한국어: <https://shrimpdev.win/ko/programs/pebblenote/>
- English: <https://shrimpdev.win/en/programs/pebblenote/>
- 中文: <https://shrimpdev.win/zh/programs/pebblenote/>
- 日本語: <https://shrimpdev.win/ja/programs/pebblenote/>

알아 둘 점:

- **요구 사항**: Windows 10 또는 11(x64), Microsoft Edge WebView2 런타임. 런타임이 없으면 설치 중에 내려받습니다.
- **코드 서명 전입니다**: Windows SmartScreen 경고가 나오면 **추가 정보 > 실행**을 누르세요.
- **업데이트**: 기본 오프라인으로 동작하며 자동 다운로드·자동 설치는 하지 않습니다. 설정 > 사용법·정보에서 수동으로 확인하거나 **업데이트 자동 확인**(기본 꺼짐, 시작 시 12시간에 최대 1회 조회, 클립보드 창에 조용한 아이콘 표시)을 켤 수 있습니다. 새 설치 파일을 공식 사이트에서 받아 그대로 실행하면 자료를 유지한 채 업데이트됩니다.
- **되돌리기**: DB 스키마 v17 — 0.6.0으로 연 자료는 0.5.x 이하 버전이 열지 못합니다. 되돌릴 수도 있다면 먼저 내보내기(설정 > 백업·데이터)로 사본을 만들어 두세요.

## 처음 실행

환영 창이 무엇을 기록하는지와 기본 단축키를 알려 줍니다. **기록 시작하기**를 누르기 전에는 아무것도 기록하지 않습니다.

| 동작 | 기본 단축키 |
|---|---|
| 클립보드 기록 열기 | `Ctrl+Shift+V` |
| 새 메모 | `Ctrl+Shift+N` |
| 모든 메모 보이기/숨기기 | `Ctrl+Shift+H` |

단축키는 설정 > 단축키에서 바꾸거나 **해제**(`지정 안 함`)할 수 있습니다. 자세한 사용법은 [사용자 가이드](docs/GUIDE.md)에 있습니다.

## 개인정보

- 모든 자료는 이 PC의 `%APPDATA%\PebbleNote`에 저장합니다. 기본적으로 오프라인으로 동작하며 로컬 메모·클립보드·파일·설정은 인터넷으로 전송하지 않습니다. 수동 **업데이트 확인**을 누르거나 **업데이트 자동 확인**을 켠 경우에만 `https://shrimpdev.win/api/version/pebblenote`에서 최신 버전 정보만 조회합니다.
- 자료는 **암호화하지 않고** 저장합니다. PC를 함께 쓴다면 일시정지, 앱별 기록 제외 규칙, 짧은 보관 기간, 기록 삭제를 활용하세요.
- 삭제한 기록은 새 백업 7개가 옛 사본을 밀어낼 때까지 자동 백업에 남을 수 있습니다. 바로 없애려면 `backups` 폴더의 파일을 지우세요.

## 소스에서 빌드

필요한 것:

- Windows 10 22H2 이상 또는 Windows 11, WebView2 런타임
- Node.js 22, pnpm 9
- Rust 1.98.0 (x64 MSVC, `rust-toolchain.toml`)과 Visual Studio C++ Build Tools

```bash
pnpm install               # 의존성 설치
pnpm tauri dev             # 개발 실행 (Vite :1420 + Rust 디버그 빌드)
pnpm build                 # 타입 검사 + 프런트엔드 번들
pnpm test                  # 단위 테스트
pnpm exec playwright install chromium
pnpm exec playwright test  # 실제 React 화면 + 제어 가능한 모의 IPC
cd src-tauri && cargo test --locked   # 격리된 DB·파일로 도는 Rust 테스트
pnpm tauri build           # 릴리스 빌드 + NSIS 설치 파일
```

설치 파일은 `src-tauri/target/release/bundle/nsis/`에 만들어집니다.

## 폴더 구조

```
src/         React 19 + TypeScript 프런트엔드 (클립보드 창, 메모, 보관함, 설정, 언어)
src-tauri/   Rust 백엔드 (Tauri 2): 클립보드 수집, SQLite 저장, 창, 트레이, 백업
tests/       단위 테스트, Playwright 브라우저 테스트, 실제 창 검증 도구
docs/        사용자 가이드와 화면 캡처
```

## 기여와 보안

[CONTRIBUTING.md](CONTRIBUTING.md)와 [SECURITY.md](SECURITY.md)를 참고하세요. 바뀐 내용은 [CHANGELOG.md](CHANGELOG.md)에 있습니다.

## 라이선스

Copyright © 2026 shrimpdev. [GNU General Public License v3.0 (GPL-3.0-only)](LICENSE)으로 공개합니다. 타사 구성 요소의 라이선스는 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)에 있습니다.
