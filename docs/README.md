# OMP Desktop 인수인계

**현재 상태**: [표시명 검색 병합과 규칙 첫 생성 관측](work-log/2026-12-18.md#표시명-검색-병합과-규칙-첫-생성-관측)에서 `cc109e5`까지의 병합과 [전체 검사 중단](work-log/2026-12-18.md#독립-작업-위치-병합과-전체-검사-보류)을 확인한다. T01–T15는 부분 인수다. T16–T18은 동일 후보와 출시 판단이 남아 있다.

**다음 행동**: 규칙 저장의 5초 판정은 바꾸지 않고, 별도 승인 뒤에만 한 번의 분리 계측으로 게시 단계별 소요와 결과 도달 여부를 가른다. 소유자 모듈 준비·사본 저장·터미널 정리는 승인 전 재실행하지 않는다. 트레이·설치본 선택은 잠금 해제된 전용 데스크톱에서만 재검토한다. [기존 인증](work-log/2026-12-18.md#s15--기존-인증-확인-전-중단)·첨부·실제 OMP 자식·브라우저 격리의 해제 조건을 유지한다.

## 목적별로 읽을 문서

| 필요한 답 | 원문 |
| --- | --- |
| 무엇을 만들고 무엇을 제외하나? | [PRD](product/PRD.md) · [요구사항과 합의 번호](product/requirements.md) |
| 어느 작업부터 시작하나? | [전체 계획](development/implementation-plan.md) · [현재 상태](development/task-tracker.md) |
| 사용자가 확인할 동작은 무엇인가? | [기능 명세와 수용 기준](specs/README.md) |
| 사용자 프로필과 프로젝트의 Skill 폴더를 어떻게 구분하나? | [조회 범위와 승인](specs/omp-management.md#skills) · [실행 근거](work-log/2026-12-18.md#프로필의-skill-폴더) |
| 어느 화면에 어떻게 표시하나? | [화면 및 Q19 시안](design/screen-specifications.md) · [원칙](design/design-principles.md) · [디자인 시스템](design/design-system.md) · [패턴](design/ui-patterns.md) · [검수표](design/ui-checklist.md) |
| 기술 선택과 책임은 무엇인가? | [ADR](adr/0001-electron-omp.md) · [역할 변경 원장과 재시작 판정 제안](adr/0002-role-recovery.md) · [기술 스택](architecture/tech-stack.md) · [구조](architecture/overview.md) |
| 어떤 데이터를 보존하고 어디서 검증하나? | [데이터](architecture/data-model.md) · [IPC](architecture/ipc-contract.md) · [OMP 연동](architecture/omp-integration.md) |
| 중단된 응답과 외부 편집 뒤 어떤 입력이 남나? | [후속 요청·초안 복구와 Git 비교 의견](work-log/2026-12-18.md#응답-도중-종료와-git-비교-의견) |
| 무엇으로 완료를 입증하나? | [테스트 전략](testing/test-strategy.md) · [인수 시나리오](testing/acceptance-tests.md) · [완료 판정](development/completion-criteria.md) |
| 작업 중 설치본 교체, 재시작 후 사용량과 외부 편집은 어떻게 검증했나? | [두 서명본의 실제 대화·복원과 격리 심사](work-log/2026-12-18.md#진행-중인-대화와-재시작) |
| 어떤 근거로 결정했나? | [RPC-UI 실측](guides/omp-rpc-ui.md) · [ChatGPT·Claude OAuth 한도 조회](guides/oauth-usage.md) · [날짜별 작업 이력](work-log/) |

## 종료·중단 시 갱신

1. 중요한 결정은 `adr/NNNN-주제.md`, 검증한 사용·운영 절차는 `guides/주제.md`, 변경된 요구사항은 해당 명세에 반영하고 이 색인에서 연결한다. 오래된 기록으로 현재 명세를 덮어쓰지 않는다.
2. `work-log/YYYY-MM-DD.md`에 `## 작업 제목`을 덧붙인다. 결과와 상태, 변경 경로, 실제 검증과 독립 리뷰, 차단 사유 및 다음 행동을 남긴다. 원문을 반복하지 말고 링크한다.
3. [추적표](development/task-tracker.md)와 이 페이지 상단의 현재 상태·재개 지점·최근 로그 링크를 갱신한다. 미완료 작업을 완료로 표시하지 않는다.
