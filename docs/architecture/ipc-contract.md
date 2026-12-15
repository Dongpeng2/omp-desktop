# Desktop IPC 계약

[프로세스 구조](overview.md)의 앱 renderer ↔ preload ↔ main 인터페이스다. 아래 이름과 필드는 **Desktop 내부 설계**이며 [OMP RPC](omp-integration.md)의 명령이나 지원 증거가 아니다. 허용 목록과 각 입력·결과·이벤트의 Zod 스키마를 먼저 공유하고 TypeScript strict 타입을 추론한다.

## 호출과 결과

- preload가 작업별 함수에 고정된 채널과 일회성 `requestId`를 붙인다. main은 등록한 앱 창의 최상위 `senderFrame`과 정확한 앱 출처를 검사하고, 알려지지 않은 키·열거값, 크기 초과, 잘못된 참조를 거절한다. `ipcRenderer`, 임의 채널·RPC·셸·SQL·파일 경로 전달 함수는 노출하지 않는다.
- 응답은 `{requestId, ok:true, data}` 또는 `{requestId, ok:false, error:{code, messageKey, retryable}}`다. 오류 코드는 `invalid`, `denied`, `notFound`, `busy`, `conflict`, `stale`, `unsupported`, `profile`(OMP 프로필 확인 실패), `cancelled`, `timeout`, `disconnected`, `io`를 구분한다. `retryable`은 사용자가 재시도할 수 있다는 뜻이지 쓰기 요청을 자동 재전송한다는 뜻이 아니다. 예외 원문·비밀값을 반환하지 않는다.
- 아래 `P`, `W`, `S`는 각각 `{projectId}`, `{projectId, workspaceId}`, `{projectId, workspaceId, sessionId}`다. ID는 불투명한 문자열이다. main이 저장된 소유 관계와 현재 신뢰·권한을 다시 검사한다. 변경 요청의 `revision`은 main이 발급한 대상 버전이다. 오래된 버전은 `stale`로 거절하고 최신 표시를 요청한다.

## 작업 허용 목록

각 그룹의 동작은 독립된 메서드다. 표의 `|`는 허용 값 중 하나, `?`는 선택 필드다. 여러 동작이 있는 행은 동작별로 해당 필드만 받는다. `id` 참조는 main이 앞선 조회·선택에서 발급한 현재 범위의 값만 허용한다.

| 그룹 | 호출 입력 → 성공 데이터 |
| --- | --- |
| `app` (R01, R14–R15) | `snapshot()` / `preferences(revision, patch)` → `{revision, settings, readOnly}`. `layout`은 `settings`에 속하며 `readOnly`는 설정 원본의 보호 상태다. 프로젝트·세션은 각 목록에서 조회한다. 창 닫기·다시 열기·명시적 종료는 main에서만 처리한다. `onQuitBlocked()`는 종료 보류 사유(`app:quit-blocked`: `busy`, `save`, `system` 중 하나)만 전달한다. 응답·종료·승인 경로가 아니다. `settingsTransfer(import\|export, revision)` → `{revision, settings, readOnly, changes, applied}`. `diagnostics(view\|copy\|save, reportId?)` → `{reportId, report, saved}`. 복사·저장에는 main이 발급한 미리보기 ID가 필요하다. 경로는 main의 선택 창으로 정한다. |
| `runtime` (R02) | `inspect()` / `select(candidateId?)` / `install(releaseId)` → `{state, candidates, current?}`. 검증한 선택에 출처·버전·프로토콜을 포함한다. `check({target: managed\|update, noticeId?})` → `{releaseId, version, notes, target, path, size}`. 알림에서 열 때만 제안 ID와 선택한 설치본을 재대조한다. 설치 전 대상·승인·유휴 상태를 검사한다. |
| `runtime` 에이전트 정의 (R06) | `agentDefinitions({})` → 두 범위의 요약과 현재 목록에 한정한 불투명 ID. `agentDefinitionBody({id})` → 별도 사용자 확인과 원본 재대조 뒤 일반 텍스트 한 건. `compareAgentDefinition({id,description?,body?})` → 현재 목록에서 본문을 연 한 건에 변경한 필드가 하나 이상인 경우만 별도 동의와 재대조 뒤 설명 값 또는 본문 변경 줄의 전후 텍스트만 반환한다. 설명은 빈 값·탭·개행 불가, 본문 줄 끝은 LF만 받는다. 숨은 문자와 비정상 유니코드는 거절한다. 원문 경로·해시·권한·실행 지시나 비교용 다른 키를 받지 않는다. `closeAgentDefinitions({})` → 해당 창의 이전 목록과 진행 중인 열람을 무효화한다. |
| `runtime` 관리 조회 (R11) | `catalog()` → `{providers, models}`. 서명 설치본 선택과 프로필 검증 뒤 별도 중립 프로세스로 조회한다. `management`는 조회만 가능한 상태이며 `ready`가 아니다. `current.management`에서 후보 없음(`noModels`)과 기존 기동 실패(`startupFailed`)를 구분한다. 인증 유무·로그인 제공 여부와 모델 후보는 [개별로 표시](../specs/omp-management.md)한다. |
| `runtime` 설정 항목 (R11) | `settingsSource({candidateId})` → `{version}`. 기존 선택 ID와 현재 설치본·연결 상태가 일치할 때만 경로·정체와 설치 시 검증한 버전·지문을 대조해 지원하는 버전만 반환한다. 목록은 앱에 포함된 표시 정보다. 조회 중 선택 변경·다른 ID·미지원판은 거부한다. 프로필 읽기·OMP 실행·값 반환·설정 변경을 하지 않는다. |
| `runtime` 설정 기록 (R11) | `recordedSettings({candidateId,projectId,workspaceId})` → `{global,project}`. 세 식별자와 위치·설치본을 앞뒤로 검증한다. 승인한 네 키의 불리언 또는 기호 프리셋 값과 파일 부재·미지정·원문 확인 필요만 전달한다. 경로·본문·지문·기타 키는 양방향 거절한다. |
| `runtime` 설정 한 항목 (R11) | `settingRecord({candidateId,projectId,workspaceId,id})` → `{id,global,project}`. 위 세 식별자의 경계와 원본 재확인을 유지한다. `id`는 같은 설치본의 공개 메뉴에서 사전 확인한 비밀이 아닌 키다. 경로나 임의 키는 거절한다. 두 기록은 각각 불리언·해당 행의 고정 선택지 순번(0부터 99 이내) 또는 `absent`·`unset`·`unknown`이다. 요청한 행과 응답의 키·종류·순번이 맞지 않으면 버린다. 원문을 받거나 돌려주지 않는다. |
| `desktopUpdate` (R17) | `state()`와 `changed` 구독 → 단조 증가하는 revision과 두 제품의 독립 상태(최근 조회, 현재판·출처, 채널, 선택 계정, 제안 ID·버전·크기·변경 내역). `check()`는 Desktop 수동 확인이다. `update({releaseId})`로 해당 제안만 검토한다. 다운로드나 설치를 승인하는 IPC는 없다. |
| `desktopUpdate` 인증 (R17) | `accounts()` → 현재 CLI 로그인 이름 목록. `select({login})` / `login()` / `disconnect()` → 확인 후 갱신된 상태. `issue()`는 확인 후 고정 GitHub 발급 페이지 한 곳만 연다. 로그인 입력은 보안 확인창의 전용 응답에만 허용한다. 일반 화면과 설정에는 자격·임의 URL·계정 전환 권한이 없다. |
| `project` (R02–R03) | `pick()` → `{candidateId, displayPath}`. `list()` / `select(P)` / `trust(candidateId, decision)` / `revoke(P, revision)` / `permission(P, mode, revision)` → `{projects, selectedProjectId?, selectedSessionId?, storageReadOnly}`. |
| `session` 작업 위치 (R03) | `status(W)` → `{git, pending, worktrees}`. `worktree(P, branch\|intentId)` → `{projectId, workspaceId, displayPath, kind}`. 생성과 미등록 Worktree 재연결 모두 main이 대상과 위험을 확인한다. 경로는 인수로 받지 않는다. |
| `session` (R03–R04, R14) | `list(P?, query, active\|archived\|deleted)` → 세션 요약 배열. `create(W)` / `open(S)` → `{session, workspace, generation, model?, thinking?, draft, history}`. `edit(S, revision, rename\|pin\|archive\|delete\|restore\|purge, title?\|pinned?)` → `{session?, opened?}`. `purge`는 [색인 영구 삭제](data-model.md)만 별도 확인한다. `history(S, generation, cursor?)` → `{messages, nextCursor?, totalMessages}`. `draft(S, revision, body)` → `{body, revision}`. `onDisconnect`는 `{S, generation}`을 전달하고 해제 함수를 반환한다. |
| `chat` (R04–R05) | `options(S, query)` → `{commands, skills, models, reasoning, permissions}`. `attach(S, fileSelection\|pastedImage)` → `{attachmentId, name, size}`. `send(S, text, attachmentIds, modelId, reasoning, revision)` → `{runId, accepted}`. `interrupt(S, runId)` / `enqueue(S, runId, steer\|followUp, text)` / `dequeue(S, runId, queueId)` → `{accepted, queueId?}`. |
| `interaction` (R05–R06) | `answer(S, generation, interactionId, choiceId\|fields\|cancel)` → `{accepted}`. `plan(S, revision, enter\|revise\|approve\|exit, feedback?)` → `{state, revision}`. `agents(S)` → `{agents}`. `messages(S, agentId, cursor?)` → `{items, nextCursor?}`. `steer(S, runId, agentId, text)` / `stop(S, runId, agentId)` → `{accepted}`. |
| `interaction` 소유권 (R05) | 상호작용 ID는 main이 세션·작업 위치·연결 세대·실행·종류·실제 요청 ID에 묶는다. 선택지 ID 또는 입력값만 전달하며 한 번 소모한다. 계획 검토는 현재 리비전과 전문에 고정한다. 실행 및 변경의 최종 동의는 별도 확인창에서만 받는다. |
| `activity` (R07) | `live(S)` → 현재 모델·추론·컨텍스트·입출력·보고한 에이전트 수. `usage(S)` → `{totals, sources}`. 같은 연결 세대를 통해 확인하는 로컬 원본만 집계하고 제공자·프로젝트·세션으로 분류한다. |
| `notifications` (R07) | `list({cursor?})` → `{items, unread, nextCursor?}`. `open({id, editor})`는 입력 저장 확인과 현재 세션·원본 대조 뒤 `{opened?, display}`를 반환한다. 파일 편집 중이면 세션을 바꾸지 않는다. 표시한 뒤 `seen({id, receipt})`으로 같은 사건과 소유 관계를 다시 확인한다. 전면·선택 알림은 승인 권한이 아니다. |
| `activity` 구독 한도 (R07) | `quotas(provider, sessionId?, refresh?)` → `{reports, activeRef?, stale}`. [한도 조회](../guides/oauth-usage.md)의 `reports`는 `{provider, accountRef, fetchedAt, limits}`만 사용한다. 구간별 `{id, label, unit, remaining?, remainingFraction?, resetsAt?, resetLabel?, status?}`를 검증한다. `accountRef`는 응답 내 임시 별칭, `activeRef`는 해당 세션과의 연결을 확인한 경우만 반환한다. |
| `files` (R08) | `list(W, folder, scanId, cursor?)` / `search(W, query, scanId, cursor?)` → 경로·위치·페이지·누락 사유. `cancel(W, scanId)`는 그 창·진행 중인 조회만 중단한다. `pending(W)`는 경로만 반환한다. `read(W, path)`는 현재 텍스트와 E(작업 위치·main 발급 handle·revision)를 반환한다. 원본 버전, 세대·파일·초안 ID·부모·루트·내용 해시와 인덱스 상태는 main이 기억한다. 복구본을 열기 전 사용자 확인이 필요하다. |
| `files` (편집) | `draft(E, text)`는 복구용 편집본을 암호화한 뒤 revision을 발급하고, `save(E)`는 사용자가 확인한 파일·편집본만 버전과 비교해 기록한다. 충돌 시 덮어쓰지 않는다. `discard(E)`는 해당 복구본만 별도 확인 후 폐기한다. `close(E)`는 암호화한 편집본을 지우지 않고 핸들을 반납한다. `editor(E)`는 디스크 파일과 사용자 선택 실행 파일을 main에서 확인한다. `selection(S, E, range, comment)`는 파일 또는 Diff 쪽과 변경 단위·버전을 다시 확인하고 UTF-16 경계와 개행을 보존하여 원문을 추출한 뒤 첨부 ID를 발급한다. |
| `terminal` (R08) | T = `{projectId, workspaceId, terminalId, generation, seq, delivery}`. `target(W)` → 1분 유효한 탭 개설권 T와 사용 가능한 셸. 대상을 하나씩 갱신하고 새 대상·취소·소비 시 이전 개설권은 사라진다. `open(T, shellId, cols, rows)`만 이 개설권을 사용한다. 실제 대상 확인과 셸 기동은 main이 맡는다. |
| `terminal` (조작) | `focus(T 또는 빈 값)`에서 표시 탭을 지정·해제한다. `input(T, text)`는 직접 입력한 글자·키만, `paste(T, text)`와 `shortcut(T, id, revision)`는 전체 내용 확인 후 실행한다. `resize(T, cols, rows)` / `ack(T)`는 크기·순서대로 표시한 출력의 누적 확인을 전달한다. `close(T)`는 해당 셸과 하위 작업을 확인한다. 강제 종료 후 `pending()`에서 소멸 확인 전 항목만 제한해서 보고 `recheck(T)`로 같은 탭을 재검사한다. 명령을 보내지 않는다. |
| `terminal` 선택 (R08) | `share(S, T, {buffer, revision, start, end, text})` → `{attachmentId}`. 같은 이벤트의 표시 선택 문자열과 양 끝을 두 번 대조한다. raw VT에서 재구성하지 않는다. 미반영 출력·순서 누락·유실·세대/범위 변경은 거절한다. 고정한 원문은 main이 소유하고 전송 때 ID와 원문 확인을 대조한다. |
| `terminal` 명령 버튼 (R08) | `shortcuts(T)` → `{items, revision}`. `saveShortcut(T, revision, title, command, shortcutId?)` / `deleteShortcut(T, revision, shortcutId)` → `{revision}`. 저장만으로 실행하지 않는다. 실행 확인은 해당 버전·경로·명령에 묶는다. |
| `git` (R09) | `changes.list(link)` → 현재 비교와 항목 ID. `changes.diff(link, revision, id, side)` → 해당 범위의 비교와 일회용 `comparisonId`. 다시 열거나 새 목록을 받으면 이전 비교는 무효다. `link`는 현재 세션 세대 또는 세션 없는 선택 작업 위치다. 쓰기는 별도 계약: `apply(link, revision, comparisonId, id, side, stage\|unstage\|revert, all 또는 blockIds)` / `commit(W, revision, message)` / `branch(W, revision, create\|switch\|merge, ref)` / `worktree(W, revision, add\|remove, targetId)` → `{revision, state}`. `review(S, revision, hunkIds)` → `{runId}`. |
| `git` 작업 위치·충돌 (R09) | `worktrees(P)` → `{items, revision}`. `openWorktree(P, targetId)` → `{workspaceId}`는 실제 경로와 신뢰 확인 후 연결한다. `resolve(W, revision, fileId, baseHash, resolution)` / `finishMerge(W, revision, continue\|abort)` → `{revision, state}`. Pull은 병합 방식으로 수행하고 충돌 시 같은 경로를 사용한다. 외부 변경이 있으면 재검사 없이 취소·덮어쓰기하지 않는다. |
| `github` (R09) | `accounts(P)` / `login(P)` → `{accounts}`. `bind(P, accountId, remoteId)` → `{bindingId}`. `publish(W, revision, bindingId, pull\|push\|pr, branch, prFields?)` → `{state, url?}`.  [계정 검증](data-model.md)은 main에서 실행 직전에 한다. |
| `checkpoint` (R10) | 현재 세대 S의 `list(S)` → `{items, interruptions}`. `preview(S, sourceId)` → `{previewId, undo, indexChanged, changes, conflicts}`. `restore(S, previewId, changeIds)` → `{applied, skipped, conflicts}`. 해당 미리보기에서 발급한 파일 또는 블록 ID만 사용한다. `acknowledge(S, id)`는 마지막으로 확인한 중단 상태를 대상별로 대조해 별도 확인 후 처리한다. |
| 작업 위치의 미결 변경 (R08·R10·R14) | 신뢰하고 선택한 작업 위치와 main이 발급한 세대로 중단한 파일 작업을 확인한다. 세션 ID를 요청에서 받지 않는다. 같은 프로젝트·루트와 원래 소유 정보를 다시 검증한다. 마지막 화면과 실제 상태가 같을 때만 해당 중단 건을 확인하며 이 경로로 다른 대화의 체크포인트 조회·적용 권한을 주지 않는다. |
| `ompSettings` (R06, R11–R12) | `list(scope, kind, query?)` → `{items, revision}`. `change(scope, kind, revision, action, input)` → `{revision, effective, restartRequired}`. `scope`는 global 또는 P. `kind`별로 provider(인증·해제·편집), model·role·agent(편집), skill(설치·갱신·편집·활성화·삭제), mcp(등록·편집·인증·활성화·연결 검사·로그·삭제), rules(편집·초기화)만 해당 입력 스키마로 허용한다. 실행·AI 작성은 해당 S의 `chat` 경로를 쓴다. |
| `ompSettings` 규칙 미리보기 (R12) | 파일 경로를 받지 않는다. `rules.inspect(W)` → `{reviewId, documents, warning}`은 고정한 네 이름과 상태·경고 여부만, `rules.read(W, reviewId, document)` → `{text}`는 한 원문만 반환한다. `rules.compare(W, reviewId, keys)` → `planId`와 파일별 변경 구분·추가할 구역·재검토 사유만. 대상 문서는 아직 검증된 적용본이 아니므로 링크는 검토 필요다. `keys`는 중복 없는 템플릿 선택이다. `rules.close(reviewId)`는 해당 검토만 닫는다. 선택을 바꾸면 `rules.close(reviewId, planId)`로 이전 비교만 폐기한다. 원문을 열어도 적용 계획을 버린다. 늦게 도착한 폐기로 다음 비교나 검토를 닫지 않는다. 창·파일 선택 세대마다 검토 한 개만 유지하고 진행 중인 조회를 포함해 덮어쓴다. 작업 위치 전환과 창 종료·재탐색은 진행 중인 조회까지 취소한다. 검토 ID를 받기 전에 닫으면 늦게 발급된 해당 ID도 즉시 닫는다. 현재 작업 위치·신뢰·원문을 다시 확인하고 새로고침·재탐색·종료 시 전 내용을 폐기한다. 쓰기·AI 제안은 별도 계약이다. 기존 문서 추가에 필요한 Git 확인만 막히면 비교 결과에 `readOnly?: conflict \| unsupported`를 표시한다. 내용·승인 계획은 고정하지 않으며 같은 비교 ID로 적용할 수 없다. |
| `ompSettings` 기존 규칙 문서 추가 (R12) | 비교한 기존 문서의 추가분 한 건만 `rules.apply(W, reviewId, planId, document)` → `{status: applied \| unchanged \| uncertain}`. 경로·바이트·선택 키·승인 여부는 받지 않는다. 새 비교는 앞선 계획을 버린다. main이 문서·선택·원본과 결과·인덱스를 묶어 별도 확인창에 추가분과 사본 보관을 표시한다. 확인 전후 재대조하고 편집·미저장본·실행·종료와 상호 배제한다. 시도한 계획을 한 번만 소비하고, 쓰기 결과는 작업 위치 기록과 실제 파일로 대조한다. 미결 상태를 성공으로 표시하거나 자동 재시도하지 않는다. 생성·연결 문서 반영·임의 편집·일괄 승인은 이 채널로 허용하지 않는다. |
| `preview` (R13) | `open(S, origin)` → `{viewId}`. `navigate(S, viewId, relativeUrl)` / `control(S, viewId, start\|stop)` / `close(S, viewId)` → `{state}`. `capture(S, viewId)` / `pickElement(S, viewId)` → `{attachmentId, summary}`. 공유는 별도 전송이다. |

파일 경로는 작업 루트 기준으로만 받는다. main이 실제 상위 디렉터리와 최종 대상을 확인해 절대 경로·상위 이탈·장치 경로·대체 스트림·심볼릭 링크와 정션을 통한 이탈을 차단한다. 외부 드롭 파일은 main에서 선택 범위를 확인한 읽기 전용 첨부로만 쓴다. 변경·실행·외부 전송에 필요한 사용자 확인은 정확한 대상과 버전에 묶고 renderer의 `approved` 같은 자기 선언을 신뢰하지 않는다. 인증 입력은 해당 인증 경로로만 일회 전달하고 상태·이벤트에 되돌려 보내지 않는다.

**복원 승인**: main은 실행·작업 위치·편집 버전·원본 및 인덱스·소유 창에 고정한 미리보기를 발급한다. 파일과 자식 블록을 함께 선택할 수 없다. 요청 첫 대기 전에 메모리에서 한 번만 회수하고, 확인 뒤 잠금 안에서 현재본·권한·유휴를 재검증한다. 복원 자체를 되돌리는 경우에도 새 미리보기를 쓴다.

**별도 확인이 필요한 작업**: 설치·갱신, 신뢰, 영구 삭제, 등록 명령 실행, 되돌리기·복원, 계정 연결과 외부 전송 등은 main이 직접 소유하는 모달 `BrowserWindow`에서 확인한다. 실제 대상·작업 내용·버전과 해당되는 계정·원격을 main이 구성하고 취소를 기본값으로 둔다. Windows 탐색기는 경로 선택에만 쓴다. 일반 화면·OS 메시지창으로 승인을 대체하지 않는다. 확인 직후에도 같은 소유권·신뢰·대상·버전·유휴 조건을 다시 검사한다.

- 소유자마다 한 요청만 연다. 사용자 값을 넣지 않는 고정 문서와 전용 sandbox preload, 별도 비영속 세션을 쓴다. 일반 앱 API와 브리지·임의 스크립트·HTML 입력·웹뷰·권한·네트워크·탐색·다운로드·새 창을 허용하지 않는다. 표시 자료는 텍스트로만 보낸다. 자식의 전용 IPC에서 실제 창과 생존한 부모 문서, 최상위 frame·URL·요청 단계·main이 발급한 일회 ID를 검증한다.
- 자식이 보이고 포커스를 유지한 750ms 이후에만 승인할 수 있다. main과 preload 모두 검사하고 이탈하면 초기화한다. 거절 후 750ms 내에 새 확인창으로 바꾸지 않는다. 넘치는 본문은 끝을 한 번 표시한 뒤에 승인할 수 있다. 활성화 뒤 해당 버튼에서 시작한 실제 누름과 클릭 또는 반복되지 않은 Enter·Space만 승인으로 인정한다. 취소·불일치·시간 초과·로딩 실패·부모나 자식의 종료·재탐색·충돌 시 실행 없이 정리한다. 응답은 재사용하지 않는다.
- [공용 업데이트](../specs/operations.md#r17-windows-배포와-승인-기반-업데이트)는 main의 시계와 진입 버튼만 공유한다. 백그라운드 확인은 `runtime.check`·설치 잠금·기존 제안을 소비하지 않는다. 대상별 선택·세대가 그대로인 최신 결과만 표시한다. 계정 또는 `Preferences`의 실제 채널 변경은 가져오기를 포함해 Desktop 제안과 승인을 폐기하고 진행 중인 다운로드를 취소한다. 선택 채널·릴리스 채널과 계정·대상 조합을 서명 목록 검증 및 적용 직전까지 대조한다.

**설치·설정·진단의 확인 수명**: `runtime.inspect()`의 후보 ID 또는 네이티브 선택 창을 사용한다. `runtime.check`의 관리형 설치와 현재본 갱신은 대상을 구분한다. main이 `releaseId`를 버전·경로·해시·기존 설치본의 정체에 묶어 한 번만 사용한다. `app.settingsTransfer`는 설정 버전을 받고 가져올 항목을 main의 확인 창에서 대조한 뒤 원본과 선택한 파일을 다시 확인한다. `diagnostics`의 보고서는 창별 최신 한 건만 유효하고 이전 ID는 `stale`이다. `project.list()`와 `project.select(P)`는 선택한 프로젝트와 `storageReadOnly`를 함께 알려 DB 보호 상태를 설정 파일 보호 상태와 구분한다. 목록에서 이미 철회한 대상을 선택해도 다시 신뢰하기 전에는 실행하지 않는다.

## 이벤트 소유권과 재연결

main만 `{scope, generation, seq, type, payload}`를 발행한다. `scope`는 앱, W 또는 S이며 `generation`은 소유 연결을 교체할 때 바뀌고 `seq`는 해당 범위·세대에서 증가한다. `requestId`와 작업 `runId`, OMP 요청 ID, 승인 `interactionId`는 서로 대체하지 않는다.

| 대상 | `type`과 핵심 `payload` |
| --- | --- |
| 앱 | `sessionSummary {sessionId, state, pendingCount}`, `notification {notificationId, sessionId, kind}`, `update {releaseId, state}`, `recovery {sessionId, kind, revision}` |
| W | `filesChanged {paths, revision}` |
| T | `terminalData {T,text}`, `terminalExit {T,exitCode}`. delivery는 정상·유실·종료·정리 보류를 구분한다. 출력 반영·크기 변경·과거 줄 제거·초기화·버퍼 전환은 표시 revision을 바꾼다. 공유 원문에는 TAB·LF·CRLF만 예외로 허용하고 그 외 C0·DEL·C1·ESC·방향 제어(U+061C, U+200E–200F, U+202A–202E, U+2066–2069)는 거부한다. |
| S | `delta {runId, messageId, text}`, `tool {runId, toolId, phase, summary, details}`, `interaction {runId, interactionId, kind, title, message?, toolId?, options?, fields?}`, `plan {runId, revision, steps}`, `agent {runId, agentId, parentId?, state, elapsedMs, result?, error?}`, `run {runId, state, settled}`, `usage {runId, sourceKey, totals}`, `preview {viewId, state}` |

승인 제목·본문은 원래 OMP 요청에서 얻은 작업과 대상을 텍스트로 표시한다. main은 명시적으로 대조할 수 있을 때만 `toolId`를 연결하고 도착 순서로 추정하지 않는다. 대상을 특정할 수 없는 변경 승인은 거부한다.

`subscribe(scope, listener)`는 해제 함수를 반환한다. preload는 Electron 이벤트 객체를 제거하고 검증한 데이터만 전달한다. main은 구독 시 `{scope, generation, seq, state}`를 먼저 보내고 같은 범위의 후속 이벤트를 순서대로 보낸다. 전환·창 파괴 시 상세 구독을 해제하되 작업은 유지한다. 중복·이전 세대는 버리고 누락·세대 변경은 재구독해 상태와 내역을 다시 조회한다. 복구할 수 없는 터미널 출력은 누락으로 표시한다. 만료·중복·다른 세션의 승인 응답은 OMP에 전달하지 않는다.
