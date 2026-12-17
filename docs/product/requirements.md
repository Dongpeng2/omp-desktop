# v1.0 요구사항 추적표

[PRD](PRD.md)의 제품 경계를 따른다. 각 행은 필수이며 같은 번호의 작업과 인수 시나리오로 연결된다. 예: R04 → [T04](../development/task-tracker.md) → 명세의 R04-AC1 등 → [AT04](../testing/acceptance-tests.md). 여러 기능을 가로지르는 기준은 각 작업에서 함께 검증한다.

| ID | 합의 | 사용자에게 보장할 결과 | 명세 |
| --- | --- | --- | --- |
| R01 | Q4, Q16, Q18–20, Q27 | Windows 11 셸, 한국어·영어 자동 감지와 선택, 라이트·다크·시스템, 패널 크기·접기 기억, Ctrl+K와 단축키 변경 | [화면](../specs/workspace.md) |
| R02 | Q5, Q9–11, Q42 | 기존 또는 관리형 OMP 설치·호환성 확인·승인 업데이트, 기존 설정 연동, 최초 프로젝트 신뢰 및 프로젝트별 OMP 권한 모드, 신규 기본 always-ask | [시작](../specs/workspace.md) |
| R03 | Q7–9, Q17, Q23 | 폴더·Git 자동 인식, Local/Worktree 선택과 충돌 안내, 프로젝트별 다중 세션 실행·검색·이름 변경·고정·보관·삭제·복원 | [프로젝트](../specs/workspace.md) |
| R04 | Q21–22 | 한글 입력, Enter/Shift+Enter, 이미지 붙여넣기·파일 드롭·@경로·/명령·Skill·모델·추론·권한 선택, Markdown 스트리밍, 중단·추가 지시·대기열 | [채팅](../specs/conversation.md) |
| R05 | Q11, Q21, Q36 | 도구별 요약 및 입력·결과·시간·오류·변경 상세, 승인·거절·질문 폼, Plan 전환·수정·승인·Todo 진행률과 오른쪽 단계별 전체 목록 | [작업](../specs/conversation.md) |
| R06 | Q24, Q32 | 현재 세션 Agents 탭의 관계 트리·실시간 상태·작업·실행 시간·기록·결과·오류, 개별 지시·중단, 사용자 정의 에이전트 설정 | [에이전트](../specs/conversation.md) |
| R07 | Q25, Q26 | 상태줄과 사용량 대시보드, 세션·프로젝트·Provider별 비용, ChatGPT·Claude OAuth 계정의 구간별 잔여량과 초기화 카운트다운, 앱 알림함·Windows 알림·선택적 소리 및 세션 이동 | [상태](../specs/conversation.md) |
| R08 | Q12, Q13 | 파일 탐색·검색·편집·저장·선택 영역 피드백·외부 IDE, 프로젝트/Worktree별 다중 터미널·셸 선택·명령 단축 실행·출력 공유 제어 | [개발 도구](../specs/developer-tools.md) |
| R09 | Q17, Q33–34 | Git Diff·블록별 Stage/Unstage/Revert·커밋·Pull/Push·브랜치·Worktree·병합·PR·AI 리뷰, 기존 인증 우선·GUI 로그인·프로젝트별 GitHub 계정 보호 | [Git](../specs/developer-tools.md) |
| R10 | Q35, Q43 | 작업별 체크포인트·변경 비교·선택 복원, 미커밋·부분 스테이징·외부 및 타 세션 편집 보존 | [복원](../specs/developer-tools.md) |
| R11 | Q28–29 | 설치된 OMP가 제공하는 범위의 전체 Provider·모델 관리, 인증·사용자 정의 및 로컬 모델·상세 설정·Default/Smol/Slow/Plan/Advisor 역할, CLI 설정 화면 전체 항목의 검색·공유·편집·초기화 | [모델·설정](../specs/omp-management.md) |
| R12 | Q30–31, Q38 | 글로벌/프로젝트 Skills 검색·설치·업데이트·삭제·활성화·실행·직접/AI 작성, MCP 등록·인증·연결·로그·도구, 프로젝트 규칙·템플릿·문서 초기화(앱의 한국어·영어 선택 적용) | [설정](../specs/omp-management.md) |
| R13 | Q39 | 격리된 개발 서버 미리보기, OMP 브라우저 제어·스크린샷·요소 지정 수정 요청 | [브라우저](../specs/developer-tools.md) |
| R14 | Q14, Q43 | 트레이 상주와 실제 종료 구분, 종료 확인, 정상·비정상 재시작 시 화면·초안·미저장 파일·작업과 복구 지점 복원, 재실행 전 확인 | [수명 주기](../specs/operations.md) |
| R15 | Q15, Q40–41, Q49 | SQLite와 JSON을 이용한 로컬 저장, Desktop 설정 내보내기·가져오기, 외부 수집 없음, 로컬 진단 센터와 정보 제거 후 복사·저장 | [데이터](../specs/operations.md) |
| R16 | Q44 | 첫 화면·전환·입력 지연, 유휴 메모리·CPU, 긴 대화와 동시 세션 성능 검증 | [성능](../specs/operations.md) |
| R17 | Q45–48 | Windows 설치형 EXE·Portable, Stable/Beta 선택, 변경 내역 안내·사용자 승인·활성 작업 중 설치 보류, 비공개 유지 | [배포](../specs/operations.md) |
| R18 | Q50–59 | 전체 v1.0 통합 검증, 재개 가능한 병렬 개발 기록, 독립 리뷰·PR·CI와 출시 판단 | [완료](../specs/operations.md) |

Q1–Q6의 대상·제품 범위·우선순위와 명시적 제외는 [PRD](PRD.md)가 기준이다. 개발 방식은 [자율 개발 지침](../development/autonomous-development.md)이 기준이다. 미검증 기능은 지원으로 간주하지 않는다. OMP 버전 제약은 [연동 계약](../architecture/omp-integration.md)에 따라 판정한다.
