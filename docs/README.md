# OMP Desktop 인수인계

**현재 상태: Q19 셸과 확인창 #6, 공용 업데이트 #7, 제한 대화 #8, 파일 복구 #9, 로컬 사용량 #10, 트레이·종료 #11, 도구·승인·계획 #12, [편집기·터미널 #13](work-log/2026-12-15.md#t08-병합과-알림함-인계), [알림함 #14](work-log/2026-12-15.md#t07-알림함-병합과-프로젝트-규칙-인계), [프로젝트 규칙 확인 #15](work-log/2026-12-15.md#t12-프로젝트-규칙-확인-병합과-모델-안내-인계), [모델 설정 안내 #16](work-log/2026-12-15.md#t11-모델-설정-안내-병합과-규칙-승인-인계) 병합.** Windows·서명 OMP 기반의 기능별 결과이며 전체 제품 인수는 아니다.

**다음 행동**: [오른쪽 TODO 탭](work-log/2026-12-15.md#t05-세션의-todo-패널)의 현재 세션·단계 전환과 기존 대화 요약을 함께 대조한다. [작업 추적표](development/task-tracker.md)에서 [기존 규칙 문서의 검토와 승인](work-log/2026-12-15.md#t12-기존-문서의-검토와-한-번의-승인) 근거 및 최신 PR 검토·CI를 확인한다. [기존 화면 전후 비교](work-log/2026-12-14.md#q19-기존-화면-검수) · [자율 개발 규칙](development/autonomous-development.md) · [새 세션 시작 프롬프트](development/start.md)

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
