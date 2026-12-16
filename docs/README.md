# OMP Desktop 인수인계

**현재 상태**: [작업 추적표](development/task-tracker.md)의 기능별 병합 지점은 [기존 규칙 승인 #17](work-log/2026-12-15.md#t12-기존-문서의-검토와-한-번의-승인), [하버 블루·P5 #18](https://github.com/Dongpeng2/omp-desktop/pull/18), [CLI 공유 기준 #19](work-log/2026-12-15.md#t11-cli와-공유하는-설정과-인증), [변경 보기 #20](https://github.com/Dongpeng2/omp-desktop/pull/20), [에이전트 정의 비교 #21](work-log/2026-12-15.md#t06-정의-비교-병합과-todo-인계), [오른쪽 TODO #22](https://github.com/Dongpeng2/omp-desktop/pull/22), [인덱스 미리보기 #24](https://github.com/Dongpeng2/omp-desktop/pull/24), [Windows 시험 복구 #26](https://github.com/Dongpeng2/omp-desktop/pull/26), [복구 시험 정리 #27](https://github.com/Dongpeng2/omp-desktop/pull/27), [CLI 설정 탐색·파일 기록 #25](https://github.com/Dongpeng2/omp-desktop/pull/25)까지다. [#31 한도 표시 계약](https://github.com/Dongpeng2/omp-desktop/pull/31)과 [#35 기존 인증 검증 근거](https://github.com/Dongpeng2/omp-desktop/pull/35)는 실제 계정 연결을 의미하지 않는다. [#36 독립 검토 기준](work-log/2026-12-15.md#독립-검토-역할-전환과-windows-재개-조건)부터 reviewer는 GPT-6.3 ASTRA다. v1.0은 미완료다.

**다음 행동**: [S01 #52](https://github.com/Dongpeng2/omp-desktop/pull/52)는 `55cc4ea`로 병합됐다. [S02 두 Worktree의 편집과 셸](work-log/2026-12-16.md#s02-두-worktree의-편집과-셸)의 최종 검토와 첫 Windows 결과는 해당 PR에서 확인한다. 병합 또는 차단 뒤에는 새 세션에서만 [S03](development/session-prompts.md#s03--작업-위치의-skill-폴더-확인--t12)의 현재 작업 위치 범위를 대조한다. [기존 보류 근거](work-log/2026-12-16.md#세션별-작업-지시로-인계) · [기존 화면 전후 비교](work-log/2026-12-14.md#q19-기존-화면-검수) · [자율 개발 규칙](development/autonomous-development.md) · [전체 개발 프롬프트](development/start.md)

## 목적별로 읽을 문서

| 필요한 답 | 원문 |
| --- | --- |
| 무엇을 만들고 무엇을 제외하나? | [PRD](product/PRD.md) · [요구사항과 합의 번호](product/requirements.md) |
| 어느 작업부터 시작하나? | [전체 계획](development/implementation-plan.md) · [현재 상태](development/task-tracker.md) |
| 사용자가 확인할 동작은 무엇인가? | [기능 명세와 수용 기준](specs/README.md) |
| 어느 화면에 어떻게 표시하나? | [화면 및 Q19 시안](design/screen-specifications.md) · [원칙](design/design-principles.md) · [디자인 시스템](design/design-system.md) · [패턴](design/ui-patterns.md) · [검수표](design/ui-checklist.md) |
| 기술 선택과 책임은 무엇인가? | [ADR](adr/0001-electron-omp.md) · [역할 변경 원장과 재시작 판정 제안](adr/0002-role-recovery.md) · [기술 스택](architecture/tech-stack.md) · [구조](architecture/overview.md) |
| 어떤 데이터를 보존하고 어디서 검증하나? | [데이터](architecture/data-model.md) · [IPC](architecture/ipc-contract.md) · [OMP 연동](architecture/omp-integration.md) |
| 무엇으로 완료를 입증하나? | [테스트 전략](testing/test-strategy.md) · [인수 시나리오](testing/acceptance-tests.md) · [완료 판정](development/completion-criteria.md) |
| 어떤 근거로 결정했나? | [RPC-UI 실측](guides/omp-rpc-ui.md) · [ChatGPT·Claude OAuth 한도 조회](guides/oauth-usage.md) · [날짜별 작업 이력](work-log/) |

## 종료·중단 시 갱신

1. 중요한 결정은 `adr/NNNN-주제.md`, 검증한 사용·운영 절차는 `guides/주제.md`, 변경된 요구사항은 해당 명세에 반영하고 이 색인에서 연결한다. 오래된 기록으로 현재 명세를 덮어쓰지 않는다.
2. `work-log/YYYY-MM-DD.md`에 `## 작업 제목`을 덧붙인다. 결과와 상태, 변경 경로, 실제 검증과 독립 리뷰, 차단 사유 및 다음 행동을 남긴다. 원문을 반복하지 말고 링크한다.
3. [추적표](development/task-tracker.md)와 이 페이지 상단의 현재 상태·재개 지점·최근 로그 링크를 갱신한다. 미완료 작업을 완료로 표시하지 않는다.
