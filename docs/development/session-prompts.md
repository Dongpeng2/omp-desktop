# OMP Desktop v1.0 — 새 세션에 붙여 넣는 작업 지시

**처음에는 S01.** 새 세션을 이 저장소에서 열고, 아래에서 **코드 블록 하나만** 복사해 보낸다. 이 파일 전체나 이전 대화를 붙일 필요가 없다. 끝나면 답변의 ‘다음 번호’를 사용한다. 같은 번호가 돌아오면 그 번호를 다시 쓰되, **차단이면 해제 전까지 건너뛴다**. S01이 막히면 S02 → S03 → S04 중 가능한 것을 고른다. 이미 처리된 번호는 반복하지 않는다.

| 필요할 때 | 복사할 블록 |
| --- | --- |
| 시작·짧은 통합 | [S01](#s01--끊긴-연결로-세션을-열지-않기--t03) 연결 종료 → S02 Worktree → S03 프로젝트 Skill 폴더 → S04 Portable 후보 |
| 실패 경로 조사·PR 한 건 재개 | [S05](#s05--여러-터미널-탭-종료--t14)–S07 |
| 제품 기능별 남은 작업 | [S08](#s08--프로젝트와-앱-설정--t01t03t15)–S12 작업 공간·대화·Git / [S13](#s13--코드-의견터미널-공유--t08)–S20 공유·설정·에이전트·알림·확장·복구 |
| 전수 검증·출시 판단 | [S21](#s21--제품-전체-잔여-인수--t01t15)–S24 |
| 번호를 잊었거나 다른 세션이 남아 있음 | [상태 확인 전용](#번호를-잊었거나-세션이-중간에-끊겼다면) |

한 세션은 **하나의 검증 가능한 결과**가 기준이다. 보통 한 AC의 한 동작 또는 기존 PR 하나다. 같은 번호에 여러 단계가 있으면 매번 첫 미완료 단계 하나만 한다. 순서는 권장 순서이며 [작업 추적표](task-tracker.md)의 의존 관계가 우선한다. 구현을 병렬로 나눌 수 있지만 같은 변경을 두 세션에서 동시에 통합하지 않는다. 전체를 연속 개발하는 [기존 시작 지시](start.md)와 함께 쓰지 않는다.

## 공통 절차 — 모든 번호에 적용

1. **기준 맞추기.** 먼저 현재 작업 위치의 AGENTS.md와 docs/README.md를 읽는다. 저장소와 원격(Dongpeng2/omp-desktop)을 확인하고 `git status -sb`, `git worktree list`, `git fetch origin main`, `gh pr list --state open`으로 실제 상태를 대조한다. 오래된 체크아웃에는 이 파일이 없거나 이전 리뷰어가 적혀 있을 수 있다. 그때는 `git show origin/main:docs/development/session-prompts.md`로 읽고 최신 main의 [작업 규칙](../../AGENTS.md)과 [인수인계](../README.md)를 다시 확인한다. 사용자 브랜치를 전환·초기화하지 않는다. 아래 짧은 SHA는 **찾는 단서**다. 로컬 전용 브랜치는 다른 PC에 없을 수 있다. 없거나 이력이 다르면 로그와 PR을 확인하고 이전 결과를 날리거나 재현 실험을 되풀이하지 않는다.
2. **범위 고정.** [자율 개발 규칙](autonomous-development.md) → [계획](implementation-plan.md) → [추적표](task-tracker.md) → [최근 기록](../work-log/2026-12-16.md)과 이후 기록을 읽는다. [PRD](../product/PRD.md) 전체가 목표다. MVP로 줄이지 않는다. 해당 [요구사항](../product/requirements.md)·[명세](../specs/README.md)·[AT](../testing/acceptance-tests.md), 실제 구현·시험을 대조하고 첫 미충족 조건과 종료 기준을 정한다. 진행 중인 작업과 별개인 기능은 시작하지 않는다.
3. **구현.** 기존 소유 작업 위치를 확인하거나 최신 기준의 별도 기능 브랜치에서 일한다. 명세와 AC부터 갱신하고, 위험 계약은 구현 전에 독립 심사를 받는다. 관찰 가능한 실패 → 최소 수정 → 관련 회귀 확인 순으로 진행한다. 구현과 판정은 분리한다. 독립된 큰 작업만 병렬로 나누고 메인이 통합한다. 문서만 바뀌면 링크와 절차를 확인한다.
4. **검증.** [검증 전략](../testing/test-strategy.md)에 따라 변경 경로·호출자 시험, 정적 검사·빌드와 필요한 실제 Windows·OMP 검증을 한다. UI는 위임받은 에이전트도 [Q19](../design/assets/q19.png)를 직접 보고 AGENTS.md의 디자인 문서와 [검수표](../design/ui-checklist.md)를 적용한다. 실제 Electron 전후 화면, 한영·라이트/다크·일반/작은 창·배율·키보드·오류 상태를 직접 대조한다. 합성 입력, 실제 서명본, 계정, 설치본, OS 조작은 다른 증거다. 수집만 한 시험·건너뜀·실패는 통과가 아니다.
5. **통합.** 최신 기준과 최종 변경 SHA를 대상으로 구현에 참여하지 않은 GPT-6.3 ASTRA `reviewer` 두 명이 명세와 품질을 각각 검토한다. 실제 모델·대상·결과를 남긴다. 기능 PR은 그 SHA의 Windows 필수 네 작업, 요구되는 사람 승인, 충돌·미해결 P0/P1 없음까지 확인 후 한 번에 하나만 병합한다. 병합 직전 기준이 달라지면 다시 대조한다. 사용자 예외는 **변경 파일이 모두 .md인 PR**의 CI 대기뿐이다. 링크 검사·리뷰는 생략하지 않는다. 실패한 실행은 보류한다. 추측만으로 재실행하거나 제한을 늘리거나 시험을 약화하지 않는다.
6. **인계하고 종료.** 관련 명세·[추적표](task-tracker.md)·[작업 기록](../work-log/)과 인계의 첫 행동을 실제 결과에 맞춘다. 미병합 내용은 해당 브랜치와 PR에 남긴다. 답변에는 **번호 / 범위·SHA·PR / 확인한 결과 / 미확인·차단과 해제 조건 / 다음 번호와 첫 행동**을 쓴다. 다음 번호는 새 세션에서만 시작한다. 남은 일이 없거나 전부 차단이면 다음 번호 대신 그 사유를 쓴다. 같은 결함은 세션을 바꿔도 최대 세 번이다.

### 유지할 결정과 한계

- **화면:** 기존 Q19 위계, Harbor 블루와 P5 펭귄을 유지한다. 임의 카드·장식·가짜 조작을 추가하지 않는다. 설정은 왼쪽 분류, 오른쪽 항목과 조작을 정렬한다. 신뢰·권한 등 앱이 결정하는 확인은 공통 앱 창을 쓴다. 오른쪽 TODO의 로마 숫자 단계와 펼치기, 한국어·영어 표시를 보전한다.
- **연동:** 같은 프로젝트·설치본·프로필의 실제 OMP 설정과 인증을 쓴다. 별도 비밀 저장소를 만들지 않는다. 세션은 이름이 아니라 프로젝트·작업 위치·세션 ID와 연결 세대로 구분한다. CLI의 기존 `/resume` 목록 가져오기는 [v1.1 후속 #42](https://github.com/Dongpeng2/omp-desktop/pull/42)이다. 공유 설정·OAuth는 v1.0이다.
- **권한:** 개발 저장소는 공개지만 설치본·배포 채널의 공개나 외부 발행은 별개다. 로그·스크린샷·시험에 개인 경로, 실제 대화, 계정, 토큰을 넣지 않는다. 개발 도구 설치 허용은 결제·서비스 가입·새 로그인·실계정 변경·사용자 자료 폐기·공개 범위 변경·외부 배포·사설 러너 등록 승인이 아니다. 기존 OpenAI의 저비용 `gpt-6-luna`도 AT11-기존 인증의 단일 계정·모델·비용·무전환 조건이 확인된 범위에서만 허용한다. 다른 제공자나 모델로 대체하지 않는다.
- **작업 위치:** 이 PC에서는 큰 별도 작업은 D, 짧은 격리 시험은 C SSD 사용 가능. 새 격리 경로의 소유권과 종료가 확실한 이번 시험 부산물만 정리한다. 경로 이름만 보고 지우지 않는다. 중단한 실제 프로필과 출처 불명 폴더는 보존한다.
- **CI:** GitHub 호스팅 Windows의 Desktop 2분할과 OMP 2분할이다. OMP 두 작업은 19.6.0 하나를 나눈 것이지 19.6.1까지 확인한 것이 아니다. [Desktop 기한](../testing/test-strategy.md#명령과-실행-환경)은 Vitest 작업자 1개·기본 20초, 일반 화면 전체 기본 60초이며 앱 종료 이벤트 30초와 별개다. [#41](https://github.com/Dongpeng2/omp-desktop/pull/41)의 조정, [#43](https://github.com/Dongpeng2/omp-desktop/pull/43)의 단계 기록, [#44](https://github.com/Dongpeng2/omp-desktop/pull/44)의 별도 복원 준비는 과거 실패의 일괄 해제 근거가 아니다.

## 인계 기준과 보류표

2026-12-16 기준이다. **병합 ≠ 해당 T 전체 인수.** [12월 15일 기록](../work-log/2026-12-15.md)과 [12월 16일 기록](../work-log/2026-12-16.md), 개별 PR의 마지막 관찰을 같이 본다. [#46](https://github.com/Dongpeng2/omp-desktop/pull/46)은 동명 사용 기록, [#47](https://github.com/Dongpeng2/omp-desktop/pull/47)은 팔레트 검색·조회 중 대상 확인, [#49](https://github.com/Dongpeng2/omp-desktop/pull/49)는 현재 연결에서 쓸 수 없는 역할 모델의 재지정 안내까지 병합됐다. #49는 역할 쓰기나 인증을 완료한 것이 아니다.

**코드 의견(T08)**: [R08-AC2](../specs/developer-tools.md)의 편집기·Git 선택에서 대상 대화의 일반 초안까지를 다뤘다. 별도 창에서 승인해야 하며 전송은 별도 조작이다. 실제 Windows의 합성 연결·임시 DB에서 취소와 저장을 확인했다. 실제 OMP 전송·터미널 출력 공유·AT08 전체 통과가 아니다. [#50](https://github.com/Dongpeng2/omp-desktop/pull/50)은 첫 Windows 네 작업을 통과해 `68c0159`에 병합됐다.

**바로 검토할 로컬 후보:** S01은 원본 확인 중 이미 종료된 연결을 새 세션으로 채택하지 않도록 하는 변경이다. 로컬 합성 검증 118건과 실제 서명본의 비정상 종료는 구분한다. S02·S03·S04는 각각 독립된 부분 인수 후보다. 기존 브랜치의 마지막 기록과 최신 main에 반영된 범위를 먼저 확인한다. 기록에 있는 첫 검증 허가는 대상·버전·진입 조건이 같을 때만 적용된다. 새 세션이 횟수를 초기화하지 않는다.

| 보류한 작업 | 다시 시작하기 위한 조건 |
| --- | --- |
| #30 → #29 → #28 → 숫자 기록 | #30의 파일 창 정리 지연 원인과 개별 기한 변경의 허용 여부부터 확인한다. 앞 PR이 검증·병합된 뒤 다음 한 건으로 진행한다. #29는 Git 부모 종료·복원 경로, #28은 설정 항목별 기록이다. |
| #38 → #33 | 원본 손상 9종 자체와 달리 Windows 설치 시험 준비와 이전 알림 DB 보존 시험이 실패했다. 개별 원인과 새 실행 조건을 해결하고 #38 병합 뒤 #33의 추가 지시 안내를 진행한다. |
| #37 | 부분 복원 준비 중 SQLite 잠금과 그 뒤 정리 오류를 구분한다. #44의 오프라인 준비가 무엇을 대체했는지 먼저 확인한다. 기존 종료 관찰을 다시 실행하지 않는다. |
| #32·#34·#40·[#48](https://github.com/Dongpeng2/omp-desktop/pull/48#issuecomment-7757001998) | 진단·설정·계획·알림은 각각 다른 변경이다. 복수 탭 재승인 뒤 종료 대기 위치가 같다는 것만으로 공통 원인을 단정하지 않는다. S05에서 각 차단 조건을 대조한다. #48은 두 서명본의 메뉴 콜백 관찰과 달리 첫 Windows 4개 중 1개가 실패했다. |
| #45 | 이력 재조회와 별개로 Windows OMP 시험이 로컬 세션을 연 뒤 도구 모드를 선택하는 단계에서 30초를 넘겼다. 승인 진입 전 상태를 규명한다. S01을 자동 해제 근거로 쓰지 않는다. |
| #23 | 프로젝트 규칙 파일 첫 생성 전 교차 복원·실행기 검증 경계를 별도로 충족해야 한다. |
| 설정 키보드 | `fix/t11-catalog-keyboard` (4ee4bc0)에서 실제 19.6.0의 마지막 Esc가 검색만 지우고 창을 남겼다. 합성 통과로 덮지 않는다. 종료와 격리가 확인되지 않은 홈·프로필은 열거나 지우지 말고 별도 검증 승인을 기다린다. |

## 복사용 작업 지시

기능별 원문: [작업 공간·설치·세션](../specs/workspace.md) · [대화·승인·에이전트·알림](../specs/conversation.md) · [편집기·Git·복구·브라우저](../specs/developer-tools.md) · [OMP 설정·인증·확장](../specs/omp-management.md) · [운영·출시](../specs/operations.md) · [완료 판정](completion-criteria.md).

### S01 · 끊긴 연결로 세션을 열지 않기 · T03

```text
OMP Desktop v1.0의 S01 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S01 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R03의 연결 확인 도중 종료되는 경우만 맡아라. fix/t03-stop-disconnected-launch (760ea11)와 현재 main의 차이부터 확인하라. 정상 생성·재개와 복원 경계의 공개 검증 조건을 먼저 확인하라. 재연결·복원·도구 전환에서 끊어진 세대를 채택하지 않고 원래 입력과 선택을 지키는지 검증하고 그 변경만 통합하라. #45를 원인으로 간주하거나 재실행하지 마라. 실제 프로세스 종료를 재현하지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S02 · 두 Worktree의 편집기와 셸 · T08

```text
OMP Desktop v1.0의 S02 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S02 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
test/t08-worktree-editor-shell (dcf627f)의 시험과 증거를 확인하라. 두 작업 위치에서 같은 이름의 파일 편집과 셸 경로가 섞이지 않는 AT08 부분만 최신 기준에 통합하라. 기존 실측을 반복 허가로 해석하지 말고 출력 전송·WSL·복구는 분리하라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S03 · 작업 위치의 Skill 폴더 확인 · T12

```text
OMP Desktop v1.0의 S03 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S03 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
feat/t12-skills-inspection (bd8d901)에서 신뢰한 현재 작업 위치의 Skill 폴더를 사용자가 직접 확인하는 동작만 통합하라. 폴더 이름·시각·표시 제외 건수, 필터와 재확인 실패 시 이전 목록 제거를 검증하라. 프로필·전역 목록·문서 본문은 읽지 말고 설치·활성화·MCP 호출도 하지 마라. 전역 검색과 상세 확인은 S18의 별도 범위다.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S04 · Portable 예비 기동 실패와 후보 재사용 방지 · T17

```text
OMP Desktop v1.0의 S04 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S04 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
test/t09-keep-failed-candidates (0c0a45b)는 브랜치 이름과 달리 T17/R17-AC3의 Portable 런처 시험이다. scripts/package-tests/switch.test.mjs에서 예비 기동이 실패할 때마다 새 후보를 할당하고 원래 선택으로 복귀하며 앞선 실패 후보를 보존하는 범위만 통합하라. 시험 키·합성 앱 근거를 실제 설치본 인수로 세지 말고 후보 삭제·등록·배포를 하지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S05 · 여러 터미널 탭 종료 · T14

```text
OMP Desktop v1.0의 S05 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S05 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R14에서 취소 후 재승인한 여러 탭의 종료 경로만 진단하라. #37·#40·#48의 기존 로그와 종료 이벤트 전 상태를 먼저 비교하라. 탭 정리·종료 거부·프로세스 종료·시험 관측 중 최초로 어긋나는 한 지점을 증명하라. 입증한 원인만 고치고 보류 PR을 한꺼번에 다시 돌리지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S06 · 창 닫기와 편집본 복구 · T08·T14

```text
OMP Desktop v1.0의 S06 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S06 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
test/t14-close-edited-file (4b64832)와 #30의 파일 창 정리 경계를 대조하라. 시험 객체 종료와 제품의 미저장본 복구를 구별하라. 먼저 차단점 하나만 해결하라. 해제된 뒤 새 격리본의 첫 편집 보관·재시작 또는 구형 편집본 복구 중 하나만 AT08-복구로 확인하라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S07 · 기존 PR 한 건의 재개 · 공통

```text
OMP Desktop v1.0의 S07 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S07 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
이 파일의 보류표에서 해제 근거가 이미 갖춰진 첫 PR 하나만 선정하라. 그 번호·실패 단계·조건·검증 허가부터 보고하고, 최신 기준에서 지적과 변경 범위만 검토하라. 대상별 허가와 독립 검토 뒤 첫 검증 한 번만 진행하라. 후보가 없거나 다시 실패하면 사유와 다음 독립 번호를 남기고 멈춰라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S08 · 프로젝트와 앱 설정 · T01–T03·T15

```text
OMP Desktop v1.0의 S08 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S08 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
AT01·02·03·15에서 첫 미검증 사용자 흐름 하나를 고르라. 창·언어·단축키와 설정 탐색, 설치 자동 인식과 관리 전용 사유, 프로젝트 신뢰·권한, 세션 선택·복원, 진단 내보내기 순으로 대조하라. 해당 경로만 보완하고 다른 항목을 통과로 세지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S09 · 입력과 첨부 · T04

```text
OMP Desktop v1.0의 S09 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S09 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R04에서 첨부·한글 조합·드롭·@경로·슬래시 명령 중 첫 미검증 동작 하나를 맡아라. 첨부는 feat/t04-attachments (5b754d7)와 test/t04-mixed-envelope-order-local (c65e668)의 로컬 전용 조건부터 확인하라. 원문과 이미지 순서·누락·취소·회수를 보존하라. 별도 허가 없이 실DB·실제 전송·공개 PR로 넘기지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S10 · 전송 중 제어와 승인 · T04·T05

```text
OMP Desktop v1.0의 S10 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S10 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R04·05의 스트리밍·중단·추가 지시와 큐, 도구 상세·질문, 계획 수정과 승인, 오른쪽 TODO 단계 중 한 흐름만 맡아라. #33·#40·#45의 변경과 보류 사유를 먼저 분리하라. 승인 전에는 쓰지 않고, 취소해도 원래 대화와 초안·다른 작업을 지키는지 확인하라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S11 · 변경 보호와 부분 복원 · T10

```text
OMP Desktop v1.0의 S11 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S11 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R10·AT10에서 복구 원본의 무결성, 혼합 스테이징, 외부 편집 충돌, 다른 세션 작업 중 하나만 맡아라. #44와 #38·#23의 적용 차이를 확인하라. 소유권이 검증된 격리 저장소에서만 승인된 변경을 다루고 충돌·중단 전후 원본, 인덱스, 사본을 모두 대조하라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S12 · Git·Worktree·GitHub · T09

```text
OMP Desktop v1.0의 S12 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S12 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R09의 남은 경계 하나만 맡아라. 미리보기와 실제 반영을 구분하고 블록 Stage/Unstage/Revert → 커밋·브랜치·Worktree·병합 → 프로젝트별 계정과 Pull/Push·PR·AI 검토 순으로 진행하라. #29와 #30의 조건을 확인하라. 제품 시험의 원격 쓰기나 계정 전환을 개발 PR 권한으로 대신 승인하지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S13 · 코드 의견·터미널 공유 · T08

```text
OMP Desktop v1.0의 S13 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S13 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R08-AC2의 실제 OMP 인수와 터미널 출력 공유를 분리하라. 편집기 또는 Git의 한쪽 선택을 지정한 대화에 넣는 한 흐름만 먼저 확인하라. 전송은 별도 승인 범위다. 터미널은 feat/t08-terminal-selection-proof (3ec5ef5)의 세 번째 정리 제한과 해제 조건을 먼저 보라. WSL·외부 IDE·명령 단축 실행은 각각 별도 검증하라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S14 · 전체 CLI 설정과 모델 역할 · T11

```text
OMP Desktop v1.0의 S14 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S14 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R11의 현재 설치본별 CLI 설정 목록과 Desktop의 지원 범위를 먼저 대조하라. 조회·조건부 선택지·유형별 편집과 초기화·충돌·CLI 동시 변경·역할 저장 중 첫 미충족 항목 하나만 구현하라. #28 → feat/t11-number-records (3e11eff) 순서와 공유 잠금·원자적 저장·복원 심사를 지켜라. 설정 전용 복제 파일을 만들지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S15 · Provider·공유 인증 · T11

```text
OMP Desktop v1.0의 S15 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S15 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R11의 기존 인증 인식, /login·OAuth 취소, 로그아웃, 사용자 정의·로컬 모델 중 한 경계만 선택하라. 같은 OMP 프로필이 원본이다. 다른 계정이나 제공자의 자동 갱신·요청이 없는지 두 서명본에서 격리해 먼저 확인하라. 계정 변경 시험과 AT11-기존 인증을 분리하고 실제 인증이나 전송 조건이 없으면 그 단계는 차단으로 남겨라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S16 · 여러 에이전트 · T06

```text
OMP Desktop v1.0의 S16 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S16 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
feat/t06-child-state (fa94b8f)의 자식 준비 신호와 신뢰 경계를 확인하라. 세션별 트리·기록 → 부모 응답 뒤 실행 중인 자식 → 지시와 개별 중단 → 사용자 정의 순으로 한 단계만 맡아라. test/t06-project-definition-approval (366b231)은 승인 전 등록·실행·DB 변경 금지다. 구판의 새 데이터 거부·버전별 격리와 복귀는 승인된 시험 환경에서 따로 검증하라. 두 세션의 작업을 섞지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S17 · 알림과 사용량 · T07·T14

```text
OMP Desktop v1.0의 S17 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S17 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
AT07에서 동명 세션으로의 복귀·알림함과 OS 알림·소리, 사용량과 계정별 한도·초기화 중 한 흐름만 선택하라. #46의 이름 구분과 #48의 트레이 메뉴 관찰을 구분하라. 실제 Windows 클릭과 등록은 별도 증거가 필요하다. 계정 필터 전에 다른 제공자까지 갱신될 수 있으면 실조회하지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S18 · Skills·규칙·MCP · T12

```text
OMP Desktop v1.0의 S18 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S18 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
AT12에서 읽기와 변경을 분리하라. 규칙 초기화와 취소, 승인된 범위의 전역·프로젝트 Skill 검색과 상세 확인, Skill 설치·편집·업데이트·활성화·제거·실행, MCP 등록·인증·연결·실패 진단 중 한 동작만 검증하라. #23 보류와 프로젝트 신뢰·실행 권한을 지키고 목록 조회나 선언 분석을 실제 연결로 세지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S19 · 격리 미리보기와 브라우저 · T13

```text
OMP Desktop v1.0의 S19 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S19 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
R13·AT13의 승인 경계부터 검토하라. 격리 창과 개발 서버 수명, 신뢰 밖 이동·권한 거부, 요소 선택·승인한 화면만 첨부, OMP 브라우저 제어 중 한 흐름만 완성하라. 로컬 시험 페이지를 사용하고 일반 사용자 브라우저와 계정 상태는 만지지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S20 · 재시작·저장·진단 · T14·T15

```text
OMP Desktop v1.0의 S20 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S20 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
AT14·AT15에서 트레이와 명시적 종료, 정상·강제 종료 복구, 설정 내보내기·가져오기 충돌, 손상·신버전 DB, 진단의 개인정보 제거 중 한 경로만 맡아라. 실제 앱과 시험 준비의 쓰기 소유자를 분리하고 격리본에서 원본·백업과 재실행 전 동의를 확인하라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S21 · 제품 전체 잔여 인수 · T01–T15

```text
OMP Desktop v1.0의 S21 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S21 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
T01–T15의 각 행을 Rxx-AC와 ATxx에 대응시켜 아직 근거가 없거나 변경으로 무효가 된 첫 사용자 흐름 하나만 채워라. UI는 설정부터 공통 조작·관리 화면, 대화·팝업·실패 상태까지 누락을 확인하라. 실제 두 OMP 버전·Windows GUI·복구가 필요한 사례를 합성 시험으로 닫지 마라. 미확인 행이 있으면 해당 번호로 돌려라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S22 · 후보 성능 · T16

```text
OMP Desktop v1.0의 S22 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S22 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
T01–T15 인수와 후보 고정 여부를 먼저 확인하라. 충족 시 AT16의 시작·전환·입력, 유휴 메모리·CPU, 긴 대화, 동시 실행 중 한 측정군만 지정 Windows 기준 장비에서 측정하라. 후보 SHA와 환경·표본·기준·결과를 남겨라. CI 소요 시간을 성능 증거로 쓰지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S23 · 설치·Portable·공용 업데이트 · T17

```text
OMP Desktop v1.0의 S23 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S23 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
T01–T15 인수와 후보를 확인하라. AT17의 새 설치·Portable·복구, Stable/Beta, 30분 경계와 절전 복귀, Desktop/OMP 각각 또는 둘 다, 다운로드·승인·작업 중 보류·실패 복귀 중 한 흐름만 검증하라. 업데이트가 있을 때만 왼쪽 아래 둥근 다운로드 버튼 하나를 공유한다. 선택한 제품만 승인 뒤 갱신하고 이전본·다른 제품·기존 자료를 보존하라. HKCU 등록·비공개 시험 릴리스는 별도 승인 전 차단이다. 외부 배포하지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

### S24 · 출시 여부 판정 · T18

```text
OMP Desktop v1.0의 S24 항목만 진행하라. AGENTS.md와 docs/README.md를 먼저 읽고, 최신 main의 docs/development/session-prompts.md에서 공통 절차와 S24 항목을 적용하라. 구버전이면 원격 확인 후 git fetch origin main과 git show origin/main:docs/development/session-prompts.md를 사용하라.
T16과 T17이 같은 동결 후보에서 통과한 뒤에만 시작하라. 전체 R/T/AC/AT·실제 OMP와 Windows·설치형/Portable·복구·성능·화면 전후·사용자 안내·최종 독립 리뷰·CI를 대조하라. 한 건이라도 실패·누락·버전 차이가 있으면 해당 번호로 돌려라. 최종 문서 PR 병합 확인 후에만 완료 판정을 보고하라. 배포하지 마라.
완료·차단 시 근거와 다음 번호를 남기고 멈춰라. 다른 번호를 시작하지 마라.
```

## 번호를 잊었거나 세션이 중간에 끊겼다면

작업 번호가 확실하면 같은 블록을 쓴다. 이전 세션이 아직 실행 중이면 동시에 같은 작업을 지시하지 않는다. 번호나 실행 여부가 불명확하면 다음 블록만 사용한다.

```text
OMP Desktop을 인계받기 전에 상태만 확인해 줘. AGENTS.md와 docs/README.md를 읽고 최신 main의 docs/development/session-prompts.md를 찾아 줘. 현재 체크아웃에 없다면 원격을 확인하고 git fetch origin main 후 git show origin/main:docs/development/session-prompts.md로 읽어 줘.
실제 worktree·브랜치·PR·실행 중인 CI·마지막 기록을 대조해 이미 진행 중인 작업, 차단과 해제 조건, 다음에 붙여 넣을 블록 하나를 알려 줘. 파일 변경·재실행·PR 조작·병합은 하지 마.
```
