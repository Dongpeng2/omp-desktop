# OMP Desktop 인수인계

**현재 상태**: [S21 · 잔여 인수 대조](work-log/2026-12-18.md#s21--잔여-인수-대조)에서 재시작한 작은 창의 명령 검색 → 설정 복귀를 확인했다. T01–T15 모두 부분 검증이다. 동결 후보가 없어 S22·S23은 대기, S24는 시작 전이다. [S15 기존 인증](work-log/2026-12-18.md#s15--기존-인증-확인-전-중단) 차단은 유지한다.

**다음 행동**: [S21 PR](https://github.com/Dongpeng2/omp-desktop/pulls?q=is%3Apr+head%3Atest%2Fs21-acceptance) 병합 후 [S08 · T01](development/session-prompts.md#s08--프로젝트와-앱-설정--t01t03t15)으로 돌아간다. [R01-AC2](specs/workspace.md)의 양쪽 패널 폭 복원 시험과 실제 대화 시험을 대조하고, 넓은 창에서 저장한 패널을 작은 창에 복원해도 입력과 패널 재열기가 가능한지 확인한다. [작업 추적표](development/task-tracker.md) · [검사 기준](testing/test-strategy.md#windows-ci-선택) · [자율 개발 규칙](development/autonomous-development.md) · [전체 개발 프롬프트](development/start.md)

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
| 무엇으로 완료를 입증하나? | [테스트 전략](testing/test-strategy.md) · [인수 시나리오](testing/acceptance-tests.md) · [완료 판정](development/completion-criteria.md) |
| 어떤 근거로 결정했나? | [RPC-UI 실측](guides/omp-rpc-ui.md) · [ChatGPT·Claude OAuth 한도 조회](guides/oauth-usage.md) · [날짜별 작업 이력](work-log/) |

## 종료·중단 시 갱신

1. 중요한 결정은 `adr/NNNN-주제.md`, 검증한 사용·운영 절차는 `guides/주제.md`, 변경된 요구사항은 해당 명세에 반영하고 이 색인에서 연결한다. 오래된 기록으로 현재 명세를 덮어쓰지 않는다.
2. `work-log/YYYY-MM-DD.md`에 `## 작업 제목`을 덧붙인다. 결과와 상태, 변경 경로, 실제 검증과 독립 리뷰, 차단 사유 및 다음 행동을 남긴다. 원문을 반복하지 말고 링크한다.
3. [추적표](development/task-tracker.md)와 이 페이지 상단의 현재 상태·재개 지점·최근 로그 링크를 갱신한다. 미완료 작업을 완료로 표시하지 않는다.
