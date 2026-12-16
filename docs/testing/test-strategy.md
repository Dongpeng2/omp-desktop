# 검증 전략

## 하나의 동작부터 끝까지

[요구사항](../product/requirements.md)에서 해당 명세와 공개 관찰 지점을 선택한다. `Rxx-ACn`을 테스트 이름이나 검증 기록에 넣는다. 한 번에 한 기준의 실패를 먼저 관찰하고 최소 구현 후 통과시킨다. 결함 수정은 사용자 경로에서 먼저 재현한다. 기존 동작의 정리만 할 때는 기존 테스트로 보존 여부를 확인한다.

| 계층 | 도구와 검증 대상 |
| --- | --- |
| 로직 | Vitest로 분할 UTF-8·줄 경계·복수 프레임·크기 제한, 잘못된 응답 ID, 중복 완료, 취소·재접속 순서, 권한과 소유권 판정 확인 |
| UI | React Testing Library로 역할·레이블·키보드·포커스·오류 복구 확인. 실제 IME, 배율, 스크롤과 가독성은 Windows에서 별도 확인 |
| 통합 | 임시 홈·작업 폴더·Git 저장소, 실제 SQLite와 설치된 OMP 프로세스 사용. [로컬 응답 제어 실험](../guides/omp-rpc-ui.md)은 반복 가능한 전송·도구 시험용이며 실제 Provider 검증을 대신하지 않는다. |
| E2E | Playwright에서 실제 Electron 창을 시작하고 preload와 main을 거쳐 결과를 관찰한다. 미지원 OS 조작은 실제 Windows에서 수동·GUI 검증하고 스크린샷과 결과를 기록한다. |
| 인수 | [AT01–AT18](acceptance-tests.md) 및 모든 명세 AC. 실제 설치형과 Portable 각각에서 주요 경로와 업데이트·종료·재시작을 확인한다. |

## 명령과 실행 환경

Windows 11에서 [매니페스트](../../package.json)의 Node·pnpm 버전을 사용한다. 저장소 루트에서 `pnpm install --frozen-lockfile`과 `pnpm exec install-electron`으로 준비한다. `pnpm test:e2e`는 직전 `pnpm build` 결과로 새 임시 사용자 데이터 폴더에서 실제 Electron 창을 연다. 개발 서버를 실행하면 main과 preload 산출물이 바뀌므로 종료한 뒤 다시 빌드한다.

- `pnpm dev`: 실제 데스크톱 실행. `pnpm format`: 로컬 명시적 포맷. CI에서 소스 파일을 수정하지 않는다.
- `pnpm typecheck`는 모든 실행 영역, `pnpm lint`는 Biome 검사, `pnpm test`는 단위·컴포넌트·격리 통합을 비대화식 실행한다. `pnpm check`는 셋 중 하나라도 실패하면 실패한다.
- **GitHub Windows**: [Desktop](../../.github/workflows/windows.yml)의 Vitest 기본은 20초다. 파일·복원 시험 중 `testMutation`에 10초를 지정한 경우만 이 기본값을 쓰고, 15초 지정은 유지한다. 일반 Electron 화면 시험의 전체 기본은 60초다. 더 긴 개별 기한, 승인·앱 종료 이벤트·외부 프로세스 및 OMP 제한, 작업당 20분은 그대로다. 로컬 기본은 Vitest 5초·화면 30초다. [러너 편차에 따른 조정](../work-log/2026-12-16.md#github-windows-화면과-파일-시험의-대기-범위)이며 제품의 응답 시간 목표가 아니다. 초과·오류·결과 불일치는 실패로 처리한다.
- `pnpm test:e2e`: 실제 창과 로컬 프로세스 인수 경로. `pnpm build`: 프로덕션 번들. 설치형과 Portable을 발행 없이 만드는 `pnpm package`는 T17에서 도입한다.
- `pnpm test:omp`: 서명된 Windows x64 `omp.exe`와 Git for Windows가 필요하다. `OMP_TEST_EXE`로 지정하거나 시스템 경로에서 찾는다. 기본 기대 버전은 `19.6.0`이다. 다른 공식 배포본은 실행 전 검증한 버전을 `OMP_TEST_VERSION`에 지정한다. CI는 공식 배포본을 임시 위치에 받고 SHA-256과 Windows 서명을 대조한다. [격리 설정](../../tests/omp/environment.ts)은 시험마다 홈·AppData·에이전트·데몬·임시 폴더를 분리한다. 같은 설치본을 쓰는 한 작업자 안에서는 OMP가 직접 푸는 버전별 네이티브 모듈만 빈 전용 임시 폴더(`PI_NATIVES_DIR`)에서 재사용하고 작업자 종료 시 제거한다. 사용자 캐시·다른 실행과 공유하지 않으며 미리 실행하지 않는다. 여러 버전은 순차 실행한다. 새 네이티브 폴더에서 첫 관리 연결은 `pnpm test:omp tests/omp/catalog.spec.ts -g "기본 모델이 없어도"`로 별도 확인한다. 인증과 과금이 없는 로컬 시험 모델이며, 실제 인증 시험은 별도다.
- `pnpm test:install tests/release/omp.spec.ts`: Windows에서 공식 19.5.1 x64의 경로를 `OMP_OLD_EXE`에 지정한다. 임시 사본만 갱신한다. 시험 전에 [최신 정식 배포](https://github.com/can1357/oh-my-pi/releases/latest)의 대상과 무결성 기준을 검토해 `OMP_TARGET_VERSION`(예: `19.6.1`)과 `OMP_TARGET_SHA256`(x64 EXE의 SHA-256 소문자 64자리)을 지정한다. 자산 메타데이터와 해당 릴리스의 `SHA256SUMS.txt`가 일치해야 한다. 고른 버전과 다른 대상이 표시되면 승인하지 않는다. 외부 공개 릴리스 메타데이터와 실행본 다운로드를 사용하며 Desktop 자체 설치 시험과 구분한다.
- Playwright의 기본 회귀 시험은 운영체제의 파일 선택과 클립보드 경계에만 시험 응답을 제공한다. 앱의 보안 확인은 항상 실제 전용 창을 열어 소유자·내용·취소·승인을 조작한다. `pnpm test:install tests/release/trust.spec.ts`는 실제 Windows 탐색기에서 폴더를 고른 뒤 제품 확인창에서 신뢰를 거절하고 다시 승인한다. 시험 산출물에는 전체 경로가 보일 수 있어 로컬에만 남긴다.
- 개발 중에는 영향받은 기능과 호출 경로를 먼저 실행한다. PR에서는 Windows의 고정된 도구 버전과 동결 lockfile로 설치해 관련 검사·빌드·E2E를 필수화한다. 출시 후보는 같은 커밋에서 전체 검증을 수행한다. CI 구성 전 문서 전용 PR은 링크·추적·시안·리뷰로 검증한다.

## 테스트 오염과 허위 통과 방지

실제 사용자 홈·세션·저장소를 시험용으로 변경하지 않는다. 외부 인증이나 실제 과금·게시가 필요한 시험은 승인된 테스트 대상에서만 수행한다. CI에는 실계정 자격 증명을 기본 전달하지 않는다. 테스트용 모델, 캡처 재생, 임시 원격을 사용했다면 범위를 명시하고 실제 연동은 따로 검증한다. 건너뛴 시험은 통과 수에 넣지 않는다.

증거는 테스트 경로·이름 또는 수동 순서, 대상 커밋·앱/OMP 버전, 조건, 기대값과 관찰값, 실패 및 미실행 사유를 포함한다. 민감한 원본 로그 대신 정제된 요약과 PR·CI 실행 링크를 남긴다. [완료 판정](../development/completion-criteria.md)은 이 근거를 사용한다.
