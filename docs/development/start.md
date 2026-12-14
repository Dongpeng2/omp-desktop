# 새 세션 시작

이 저장소의 루트에서 새 OMP 세션을 연다. 사용자가 선택한 GPT Astra-6.3 모델과 Persistent 모드를 실행 환경에서 설정한다. 아래 텍스트는 모드나 역할 설정을 변경하지 않는다. 독립 검토에는 Claude Opus 5.5로 설정한 `reviewer` 역할이 필요하다.

```text
OMP Desktop v1.0 전체를 구현하라. AGENTS.md와 docs/README.md를 먼저 읽고
이어 docs/development/autonomous-development.md, implementation-plan.md,
task-tracker.md를 같은 development 폴더에서 읽어라. 시작 또는 재개 위치를
실제 작업 상태와 대조하고 미완료 작업부터 진행하라. 이번 목표는 MVP가 아니다.

확정된 PRD와 기능별 AC에 따라 SDD → TDD로 구현하라. 독립 작업은 병렬로 나누고
메인이 통합하라. 위험 계약은 구현 전에, 기능 PR과 최종 후보는 병합·완료 전에
Claude Opus 5.5 reviewer 서브에이전트에게 독립적으로 검토받아라.
실제 OMP, Windows GUI, 복구 및 설치본 검증을 생략하지 마라.

기능 브랜치에서 작업하고 독립 리뷰와 CI가 통과한 PR만 병합하라.
작업별 증거, 리뷰, 재개 지점을 저장소에 남겨라. 승인 범위 안에서는 다음 작업을
기다리지 말고 계속하라. 차단된 작업은 이유와 해제 조건을 남기고 독립 작업을 계속하라.
범위 축소, 공개 전환, 결제, 사용자 데이터 폐기, 외부 배포는 임의로 하지 마라.
모든 필수 조건이 충족될 때만 docs/development/completion-criteria.md에 따라
v1.0 완료를 보고하라. 미검증 항목은 통과로 처리하지 마라.
```
