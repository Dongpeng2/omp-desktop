# 로컬 데이터와 복구 계약

R01–R03, R07–R10, R14–R15, R17의 저장 기준이다. 앱 데이터는 Windows 사용자별 Electron `userData` 아래에 두고 main 한 곳에서 쓴다. 설치본·Portable 모두 실행 파일이나 프로젝트 폴더에 Desktop DB를 만들지 않는다. OMP의 설정·인증·대화·세션 파일은 원래 위치에서 OMP가 관리한다. Desktop 전용 OMP 프로필이나 대화 사본을 만들지 않는다.

## SQLite 논리 스키마

`id`는 main이 발급한 불투명한 키, 시간은 UTC 밀리초다. `…Id`는 아래 소유 테이블의 외래 키로 검사한다. `ompSessionId`, 외부 계정 식별자와 작업 출처 키는 외부 값이다. `?`는 아직 확인하지 못했거나 해당하지 않는 값이다.

| 테이블 | 필수 열과 제약 |
| --- | --- |
| `projects` | `id, rootKey, displayPath, name, trustedIdentity?, approvalMode, sortOrder, retiredAt?` — 활성 행에만 `rootKey` 고유 제약을 둔다. 폴더의 볼륨·파일 식별자가 바뀌면 신뢰를 다시 묻고 새 ID를 부여한다. |
| `workspaces` | `id, projectId, kind(local/worktree), rootKey, repoKey?, identity, retiredAt?` — 활성 행에만 `rootKey`가 유일하고 활성 Local은 프로젝트당 하나다. 제거·경로 교체 시 이전 행과 필요시 이전 프로젝트를 비활성화한 뒤 새 행을 만든다. 옛 세션·복구 자료는 연결 끊김으로 보존한다. |
| `worktreeIntents` | `id, projectId, displayPath UNIQUE, branch, oid, repoKey, createdAt` — 승인·재검사 후 Git 명령보다 먼저 커밋한다. 생성 확인 후 실제 작업 위치 등록과 같은 트랜잭션으로 지운다. |
| `terminalShortcuts` | `id, workspaceId, title, command, revision` — 사용자가 명시적으로 등록한 명령만 보관하며 실행 전 실제 작업 위치와 내용을 확인한다. 설정 내보내기·진단에서 제외한다. |
| `terminalLeases` | `workspaceId, terminalId, generation, jobKey, shellId, state` — 열기 전 세대별 256비트 무작위 Job 이름과 `opening`을 기록한다. 동일 사용자의 전용 임시 증거(PID·FILETIME 생성 시각·exe 정체)는 소멸 확인에만 쓴다. 실행 권한·명령·출력은 보존하지 않는다. 종료와 소멸 확인 후 해당 증거만 삭제한다. 설정 내보내기·진단에서 제외한다. |
| `sessions` / `sessionIndex` | `id, workspaceId` / `sessionId UNIQUE, storeKey, ompSessionId, title, pinned, sortOrder, archivedAt?, deletedAt?, lastOpenedAt` — OMP 저장 위치와 ID 조합 `(storeKey, ompSessionId)`은 유일하다. 프로젝트·보관 상태·최근순으로 목록을 찾고 제목과 프로젝트명으로 검색한다. |
| `githubBindings` | `projectId, host, accountKey, login, remoteName, repositoryKey` — `(projectId, remoteName)`당 하나. 표시 이름이 아닌 인증 주체와 원격을 함께 고정한다. |
| `runs` | `id, sessionId, state, startedAt, endedAt?, stopReason?` — 실행 의도부터 전체 종료까지 추적한다. 복구용 상태이지 실행 명령이나 승인 내역이 아니다. |
| `recovery` | `sessionId, kind(composer/editor), itemKey, revision, baseHash?, body, updatedAt` — `(sessionId, kind, itemKey)`별 최신 초안. 편집기는 작업 루트 기준 상대 경로와 열었을 때의 파일 해시를 쓴다. |
| `checkpoints` / `changes` | `id, runId, state, createdAt, sourceRef?` / `checkpointId, relativePath, beforeRef, afterRef?, indexBefore, indexAfter?, attribution` — 한 지점에서 경로별 하나. 참조는 복원 가능한 원본과 해시·종류·모드를 식별한다. 파일 부재와 빈 파일을 구별한다. |
| `restores` / `restoreItems` | `id, checkpointId, state` / `restoreId, relativePath, preRef, preHash, expectedHash, state` — 쓰기 전에 복원 직전 원본 및 기대 결과를 기록한다. 중단 후 현재본이 양쪽 어디에도 맞지 않으면 충돌이다. |
| `usage` | `sessionId, sourceKey, provider?, model?, measuredAt, inputTokens?, outputTokens?, cost?, currency?` — `(sessionId, sourceKey)`로 중복 반영을 막는다. 같은 원천의 누적 스냅샷은 교체하고 개별 사용량과 중복 합산하지 않는다. 출처 없는 금액·한도·Provider를 추정하지 않는다. |
| `notifications` | `id, sessionId, runId?, kind, targetKey?, createdAt, readAt?` — 내용을 복제하지 않고 상태와 이동 대상을 보관한다. 만료된 승인 요청은 실행할 수 없다. |
| `appState` | 단일 행 `cleanExit, selectedSessionId?, openItems` — 열어 둔 탭·파일 식별자만 저장한다. PID나 활성 권한을 복원하지 않는다. |

Windows 저장 세부 사항: `projects`, `sessionIndex`는 각각 변경 검사용 `revision`을 가진다. `workspaces.displayPath`는 해당 작업 위치의 실제 경로다. `appState`는 `id=1`인 단일 행이며 프로젝트만 선택한 경우를 위한 `selectedProjectId?`와 마지막으로 연결을 확인한 `runtimePath?`, `runtimeIdentity?`를 포함한다. 설치본 식별 정보는 재검증 대조용이지 실행 권한이 아니다. 설정 백업·진단으로 내보내지 않는다.

세션 색인은 앱에서 생성·열기에 성공한 항목만 대상으로 한다. 이름 변경은 OMP 결과와 대조한다. 보관·삭제는 목록 상태 변경이며 삭제 표시 후에도 원본이 있으면 복원할 수 있다. 원본이 없으면 연결 실패를 표시한다. **영구 삭제는 실행 중인 작업과 미저장 자료를 먼저 처리하고 별도 확인 후 `sessionIndex` 행만 제거**한다. 검색·복원·알림 이동에서 제외하고 OMP 원본·작업 폴더·체크포인트는 연쇄 삭제하지 않는다.

`storeKey`에는 main만 읽는 OMP 원본의 정확한 파일 위치와 저장소·파일 정체를 기록한다. 이름·경로 하나로 다른 세션에 접근할 수 없다. 실경로와 신뢰 확인은 원본 열기·수정의 필수 조건이다. 단, 색인 메타데이터 정리는 실행 권한과 구분한다. 신뢰를 철회했거나 원본·작업 위치가 달라져도 실행·미종결 작업·미저장 복구 자료·진행 중인 복원이 없고 중립 위치에서 저장된 OMP ID의 점유가 없음을 확인한 경우에만 정확한 휴지통 항목을 제거할 수 있다. 삭제 대상과 범위를 main에서 따로 확인하고 직후 조건을 재검사한다. 원본을 열어 점유하거나 복원하지 않는다.

Worktree는 신뢰한 Git 루트에서만 다룬다. main이 절대 경로의 Git으로 셸·대화형 인증·훅·주입된 Git 환경을 차단한다. 원본·공통 저장소·미사용 브랜치·시작 OID·다른 작업과 중첩하지 않는 새 형제 경로와 실행 가능성을 확인받는다. 기존 브랜치나 파일을 강제로 바꾸지 않는다. 중단 후 남은 의도는 사용자가 신뢰를 확인한 뒤에만 실제 Worktree 목록과 대조한다. 확인된 대상만 명시적으로 연결하며 불일치 시 수동 처리 경로를 안내한다.

## JSON과 민감 정보 (R01, R15, R17)

- Desktop 설정 JSON은 `schemaVersion, locale, theme, layout, shortcuts, notifications, updateChannel`을 갖는다. `layout`은 창 위치·크기와 패널 폭·열림 상태다. 가져오기는 버전·타입·허용값과 단축키 충돌을 검사하고 바뀔 항목을 확인받은 뒤 한 번에 교체한다. 내보내기는 이 키의 공개 설정값만 다시 구성한다. 신뢰·권한·경로·계정·실행 명령·초안·OMP 설정은 가져오거나 내보내지 않는다.
- 자격 증명은 OMP와 Git/GitHub의 인증 수단에 맡긴다. OAuth 등으로 별도 보관이 필요한 GitHub 자격은 OS 보호 저장소에만 둔다. DB·JSON·프로세스 인수·로그에 인증값을 넣지 않는다. 초안·복구 파일은 사용자 전용 접근 권한으로 보호하고 진단·설정 백업에서 제외한다. 진단은 버전, 상태 코드, 자원 수치 등 허용 필드만으로 구성한다. 원문 명령·환경·대화·절대 경로는 제외한다.

## 계정과 원격 검증 (R09)

1. 기존 Git·GitHub CLI 인증을 우선 조회하고 필요하면 GUI에서 로그인한다. 사용자가 확인한 프로젝트·호스트·원격 저장소와 계정의 안정적인 식별자를 연결한다. `user.name`·이메일은 커밋 작성자이지 Push 권한의 증거가 아니다.
2. Pull·Push·PR 직전에 **실제로 사용할** 원격 URL(쓰기 시 push URL 및 재작성 결과), 저장소·브랜치, 같은 전송 수단의 인증 주체를 다시 구한다. 프로젝트 바인딩과 비교하고 목적지와 계정을 보여 준다. SSH와 HTTPS, Git과 PR 인증을 서로의 증거로 쓰지 않는다.
3. 계정·대상이 다르거나 모호하면 실행하지 않고 재인증·재선택 후 다시 확인한다. 실행도 검증한 대상과 인증 문맥에 한정한다. 프로젝트 전환을 위해 전역 Git 설정이나 CLI의 기본 계정을 바꾸지 않는다.

## 쓰기·마이그레이션·복구 순서 (R10, R14–R15)

1. 시작 시 SQLite 외래 키 검사를 켜고 `user_version` 및 JSON 버전을 읽는다. 구버전은 SQLite 백업 API 또는 `VACUUM INTO`로 만든 일관된 DB와 기존 JSON을 버전별로 사용자 전용 위치에 보존한 후 순서대로 변환한다. 부모 테이블 재생성이 필요할 때만 트랜잭션 밖에서 외래 키 검사를 끄고 종료 시 반드시 다시 켠다. 같은 트랜잭션에서 스키마·데이터 변환, `foreign_key_check`와 `integrity_check`, 버전 갱신 후 커밋한다. JSON은 같은 디렉터리의 임시 파일에 기록·동기화·검증한 뒤 원자적으로 교체한다. 두 저장소는 각자 버전에서 재개할 수 있어야 한다. 알 수 없는 신버전·손상·실패 시 해당 저장소는 **읽기 전용**이다. 메모리 기본값을 쓰더라도 창 이동·종료를 포함한 자동 저장과 수동 덮어쓰기를 막고 복구 경로를 안내한다.
2. 이전 `cleanExit`와 미종결 작업을 읽고 새 실행의 `cleanExit=false`를 먼저 커밋한다. 초안별로 main이 발급한 마지막 저장 버전을 기준으로 한 번에 한 요청만 쓴다. main은 일치하면 새 버전을 발급해 커밋 후 응답한다. 응답을 기다리는 동안 바뀐 입력은 별도 보존해 다음 요청으로 보낸다. 충돌 시 로컬 입력을 유지하고 비교한다. 전환·정상 종료 전 남은 쓰기를 끝낸다. 접수된 버전까지만 편집칸에서 비운다. 송신 전에 `recovery`의 별도 `composer` 항목으로 실행·요청·종류·순서·버전·내용·송신 전 이력 기준을 보존한다. 접수·큐 변화·이벤트만으로 삭제하지 않는다. OMP가 실제 저장한 사용자 메시지의 순서·내용·동일 문장 횟수와 대조해 확인된 항목만 지운다. 회수·중단·미확정 항목과 이후 편집은 별도 보존한다. 편집기 초안은 파일 저장이 확인된 버전까지만 지운다.
3. 변경 가능 작업 전에 실행 의도와 복구 지점을 남긴다. [체크포인트 검증](omp-integration.md)을 거친 원본을 확보한다. 대상은 선택한 작업 루트의 일반 파일(부분 Stage·미추적·무시 파일 포함, 비Git도 동일)과 별도로 기록한 Git 인덱스다. Git 내부 저장소·경계 밖 대상은 포함하지 않는다. 링크를 따라가지 않는다. 경로가 사전 확정되지 않는 작업은 전체 범위의 원본을 먼저 확보한다. 루트 이탈·대상 미확인·용량 부족·접근 실패로 보호할 수 없는 변경은 실행하지 않고 사유를 알린다. 스냅샷은 `userData`의 사용자 전용 공간에 내용부터 내구성 있게 저장한 다음 참조를 커밋한다. 프로젝트의 Git 객체나 임시 인덱스에 보존을 의존하지 않는다. 자동 폐기하지 않는다. 작업 후 실제 파일과 Git 인덱스를 **별도로** 비교해 출처와 결과를 확정한다. 작업 전후 차이만으로 작성자를 단정하지 않는다.
4. 선택 복원은 작업 전·후·현재를 비교한다. 사용자·타 세션 변경이 섞였거나 출처가 불명확하면 자동 덮어쓰기를 막고 차이를 제시한다. 적용 직전에 대상과 인덱스를 재검사하고 현재본과 복원 저널을 먼저 커밋한 뒤 선택 부분만 역적용한다. 인덱스와 비선택 변경을 유지한다. 작업 자체가 인덱스를 변경했다면 해당 차이를 별도 표시하고 작업 파일만 되돌려 전체 복원으로 표시하지 않는다. 복원 중단 시 파일별 실제 해시로 적용·미적용·충돌을 구분한다. 일괄 `reset`·`clean`으로 복구하지 않는다.
5. 실제 종료는 마지막 저장과 프로세스 정리가 끝나야 `cleanExit=true`로 기록한다. 비정상 종료 시 진행 중이던 작업은 결과 미확인으로 표시하고 원본·점유·체크포인트를 대조한다. 초안은 별도 버퍼로 열고 디스크 변경 시 비교한다. 재전송·재실행·복원 적용은 사용자가 선택한 뒤에만 한다.
6. X는 창을 파괴하지 않고 숨긴다. 종료·재생성 전 남은 쓰기를 기다린다. 강제 종료 후에는 살아 있는 프로세스와 점유 해소를 확인할 때까지 같은 대상의 자동 실행과 복원을 막는다.
7. 업데이트 첫 시작은 기존 저장소를 보존하고 분리한 후보 사본에서 변환·무결성·첫 창 동작까지 확인한다. 성공 표시와 활성 저장소 전환은 한 번의 원자적 교체로 한다. 그 전 실패·강제 종료면 기존 실행 파일과 기존 저장소를 그대로 사용한다. 전환 뒤 구버전은 신버전 자료를 자동 복원하거나 덮어쓰지 않는다. 이전 버전 복구 시 현재 자료를 별도 보존하고 백업의 버전과 시각을 보여 준 뒤 사용자 확인을 받아 별도 사본에서 연다.
