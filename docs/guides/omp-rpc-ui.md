# OMP RPC-UI 연동 검증

**2026-12-14 · Windows x64 · OMP 19.6.0** — 터미널 화면을 파싱하지 않고 채팅, 도구 승인, 질문, 세션 재개, 서브 에이전트 모니터링을 구현할 수 있다. RPC-UI는 화면이 아니라 JSONL 통신 규격이다. 이 문서는 실험 결과이며 프레임워크 채택 결정은 아니다.

## 검증 조건

실제 `omp.exe`를 임시 작업 폴더에서 실행했다. 홈, 에이전트 설정, 세션 저장 경로를 임시 폴더로 분리했다. 외부 계정 대신 루프백의 OpenAI 호환 테스트 제공자에서 텍스트 조각, 도구 호출, 중단 가능한 지연 응답을 보냈다. 파일 작업·승인·세션 저장·서브 에이전트 실행은 OMP가 실제로 수행했다. GUI, 공급자별 인증, 실제 모델의 판단과 응답 품질은 시험하지 않았다.

## 관찰한 동작

| GUI 기능 | 요청 또는 이벤트 | 실행 결과 |
| --- | --- | --- |
| 연결 | `ready` → `negotiate_protocol` | 기본 v1, 지원 목록 `[1, 2]`, v2 협상 성공. stdin을 닫은 5개 프로세스 모두 종료 코드 0. |
| 모델 선택 | `get_model_picker`, `get_available_models`, `set_model`, `get_state` | 등록한 두 모델을 조회하고 선택을 바꿨다. 변경된 모델로 요청이 전달됐다. |
| 채팅과 이미지 | `prompt`, `message_update`, `prompt_result` | 한글 응답을 두 `text_delta`로 수신했다. 입력한 PNG가 제공자에 WebP로 전달됐다. |
| 중단·추가 입력 | `abort`, `steer`, `follow_up`, `remove_queued_message` | 응답 중 중단 결과는 `aborted`. 다음 질문은 정상 완료됐다. 대기 중인 지시를 제거하자 후속 질문만 제공자에 전달됐다. |
| 도구 및 승인 | `tool_execution_start/update/end`, `extension_ui_request` | `always-ask`에서 `write` 실행 전 `select` 승인 요청을 받았다. 거절하면 파일이 없고 승인하면 실제 파일이 생성됐다. `read`로 한글 내용을 확인했다. |
| 사용자 질문 | `ask` → `form` → `extension_ui_response` | 별도 opt-in 없이도 폼을 받았다. `data`로 제출한 한글 답이 다음 모델 요청에 포함됐다. `cancelled: true`로 취소한 사례는 턴이 중단됐다. |
| 세션 | `new_session`, `set_session_name`, `fork`, `switch_session`, `open_session` | 새 세션이 비었고 분기 ID가 달랐다. 프로세스를 다시 시작해 ID로 열자 제목, 선택 모델, 마지막 완료 응답이 복원됐다. 없는 ID로 전환하면 원래 세션이 유지됐다. |
| 대화 이력 | `get_messages_page`, `get_tree`, `get_session_stats` | 페이지 이동, 트리와 통계 조회 성공. 스트리밍 중 페이지 요청은 `session_busy`, 이전 스냅샷의 커서는 `stale_cursor`로 거절됐다. |
| 서브 에이전트 | `set_subagent_subscription`의 `events`, `get_subagents`, `get_subagent_messages` | 실제 `task`의 시작·진행·완료와 대화를 받았다. 다른 실행에서는 `steer_subagent` 요청이 수락됐고 `cancel_subagent` 후 `aborted`를 받았다. 지시 반영 여부는 미검증이다. |
| 동시 열기 | `get_session_lease`, `switch_session` | 다른 프로세스의 점유를 감지했다. 전환은 취소되지 않았지만 `notice`의 `session-persistence` 경고가 별도 파일로 저장한다고 알렸다. |

## GUI가 직접 처리할 사항

1. **응답과 완료를 구분한다.** 요청 `id`로 응답을 연결한다. `prompt`의 성공 응답은 접수다. 로컬에서 끝난 요청(`data.agentInvoked: false`) 외에는 `prompt_result`를 기다린다. 실제로 `completed`이면서 `sessionSettled: false`인 시점에 자식이 실행 중이었다. 전체 유휴 전환은 `session_settled` 또는 `get_state.isSettled`로 확인한다.
2. **승인 대기와 실행 중을 구분한다.** 쓰기 시작 이벤트가 승인 요청보다 먼저 왔다. 반대로 질문 폼은 `ask` 시작 이벤트보다 먼저 왔다. UI 요청의 `id`로 답하고, 지원하지 않는 대화상자는 취소한다. 폼 HTML을 신뢰하지 말고 허용한 입력 요소만 렌더링한다. 도구 거절은 `tool_execution_end.isError: true`였지만 최종 턴은 `completed`였다.
3. **일반 RPC 전달기를 화면에 공개하지 않는다.** `--approval-mode always-ask`와 도구 제한을 적용한 상황에서도 호스트의 직접 `bash` 요청(`echo rpc-local-test`)은 승인 UI 없이 실행됐다. 모델 도구 승인과 호스트 권한은 다르다. 앱에서 허용한 동작만 노출한다.
4. **세션 목록은 별도 설계한다.** `list_sessions`, `get_sessions`는 모두 `Unknown command`였고 이 버전의 `RpcCommand`에 전체 목록 조회가 없다. 앱에서 연 세션은 프로젝트별 ID와 제목을 기록하고, 열 때 실제 `get_state` 값으로 갱신하는 방안을 권장한다. 기존 CLI 이력 전체 검색은 별도 검증이 필요하다. 점유 중인 세션을 같은 파일로 계속 쓸 수 있다고 가정하지 않는다.
5. **복원 시 화면을 다시 구성한다.** 중단 직후에는 사용자 메시지와 `stopReason: aborted`인 응답이 있었지만 다른 세션을 거쳐 다시 열자 사용자 메시지만 남았다. 중단된 부분 응답 보존을 약속하지 않는다. `stale_cursor`이면 기존 페이지와 섞지 말고 처음부터 조회한다.

## 재검증 절차

- 임시 홈과 `PI_CODING_AGENT_DIR`를 분리하고 그 안의 `models.yml`에 테스트 제공자와 모델을 등록한다. 기존 인증 환경변수를 물려주지 않는다. `--offline`만으로는 외부 통신이 차단되지 않는다.
- 사용한 실행 형태: `omp --mode rpc-ui --model probe/alpha --offline --no-context-files --no-skills --no-rules --no-extensions --no-lsp --no-tools --tools read,write,ask,task --approval-mode always-ask --session-dir <임시 세션 경로>`.
- `ready` 수신 후 아래 요청을 한 줄씩 보내고 같은 `id`의 응답을 확인한다. v2는 지원 목록에 있고 `rpc_chunk` 재조립을 구현한 경우에만 선택한다. `prompt`에는 동작 중인 테스트 제공자가 필요하다.

```jsonl
{"id":"1","type":"negotiate_protocol","protocolVersion":2}
{"id":"2","type":"get_state"}
{"id":"3","type":"set_subagent_subscription","level":"events"}
{"id":"4","type":"prompt","message":"한글 스트리밍 확인"}
```

- 승인 검증은 제공자가 서로 다른 임시 파일에 `write`를 요청하게 하고 `select`의 옵션 중 거절과 1회 승인을 각각 돌려준다. 파일 생성 여부와 도구 결과를 함께 확인한다. 중단 검증은 첫 델타를 받은 뒤 제공자가 응답을 끝내기 전에 `abort`를 보낸다.

## 기능별 추가 실측 — 19.6.0

같은 Windows x64에서 임시 홈·AppData·작업·세션을 분리하고 허용한 환경 변수만 전달했다. 외부 계정 대신 루프백 제공자가 응답과 도구 호출을 제어했다. **아래는 프로토콜 동작이지 Desktop의 인수 결과가 아니다.**

- **T02·T04 전송**: v1에서 1,048,576바이트를 넘긴 이력은 크기 오류였다. v2에서 한글 385,000자의 응답 중 3,360,841바이트 이벤트가 13개 `rpc_chunk`로 왔다. `chunkId,index,count,byteLength,data`의 일관성, 0부터 연속된 순서, 바이트 수와 Base64를 검사한다. 한 조각 최대 256KiB, 최대 256개·합계 64MiB다. 각 조각은 UTF-8 경계가 아니다. **바이트를 결합한 뒤** 엄격한 UTF-8과 JSON을 검증한다. 한글과 이미지 7개의 이력 재조립, 중복·누락·순서·ID·길이 오류의 실험용 디코더 거부를 확인했다. [프레임 규격](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/modes/rpc/rpc-frame.ts)
- **T03 재개**: `open_session`은 없는 UUID에도 `resumed:false`로 **새 세션을 만든다**. 점유 파일을 강제로 열면 `session-persistence` 경고와 함께 다른 ID가 생겼고 점유 해제 후에도 ID 조회가 다른 파일로 연결됐다. `get_session_lease {sessionIds}`의 `held`(자기 포함)·`unknown`을 먼저 검사한다. 원본 파일로 `switch_session {sessionPath}`한 뒤 실제 ID와 파일을 모두 대조해야 한다. 강제 종료 후 부분 응답은 사라졌고 완료 응답과 사용자 입력만 복원됐다. `get_messages_page`는 오래된 순서, 최대 256개였다.
- **T04 입력**: `set_thinking_level`로 미지원 수준을 보내도 다른 수준으로 성공한 사례가 있다. `get_state`와 재대조한다. `set_interrupt_mode {mode:"wait"}`에서 `queue_update`로 `steering,followUp,liveSteered`를 확인했다. `remove_queued_message {queue,message}`는 같은 문장의 첫 항목만 제거한다. 이미 소비됐으면 성공 응답 안의 `removed:false`다.
- **T05 계획·권한**: RPC-UI의 `/plan`과 `/plan-review`는 모드 전환 없이 일반 프롬프트가 됐다. [ACP](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/modes/acp/acp-agent.ts)의 `session/set_mode`로는 Plan 전환·수정·승인이 됐지만 승인창은 앞 12줄만 보였고 계획 파일 변경 뒤 이전 승인도 수락했다. 별도로 허용한 셸 명령은 계획 승인 전에도 파일을 생성했다. `always-ask`에서 `tools.approval.write:allow`는 승인창을 생략했다. 도구별 예외·자식까지 독립적으로 통제해야 한다. `get_state.todoPhases`와 `tool_execution_end.result.details.phases`에서 추가·재개·완료·포기를 구분했다.
- **T06 자식**: 동명 자식 둘을 실행하고 한 ID에만 `steer_subagent`를 보냈다. 다음 모델 입력과 `get_subagent_messages`에서 해당 자식에만 반영됐다. 다른 자식의 `cancel_subagent` 후 `aborted`와 `session_settled`를 관찰했다. 종료 후 같은 연결에서는 이력이 보이나 재시작 후에는 같은 이름으로 다시 조회할 수 없었다. 부모 `task` 승인만으로 자식 쓰기가 별도 승인 없이 진행된 사례도 있었다.
- **T10 보호**: 부분 Stage·미추적 파일을 둔 임시 저장소에서 `checkpoint` → `write` → `rewind` 후 **작업 파일은 되돌아오지 않았다**. `changes.jsonl`은 외부 변경을 `gap`으로 기록했지만 누락 가능성이 있으며 [원본 보존](../architecture/data-model.md)을 대신하지 않는다. [변경 기록](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/commit/selective/journal.ts)
- **T11·T06 설정**: 인증 없는 격리 환경에서 `get_login_providers`로 104개 ID를 받았고 실제 사용 가능한 로컬 모델 목록은 별도였다. `omp config path`는 에이전트 디렉터리다. 그 아래 `models.yml` 변경 후 재시작하고 `get_available_models`와 실제 요청으로 추가·수정·삭제를 확인했다. `omp config set modelRoles` 후 `get_model_picker` 및 각 `--model @역할`의 실제 요청에서 다섯 매핑을 확인했다. 동명의 전역·프로젝트 `agents/*.md`는 프로젝트가 우선하며 잘못된 프로젝트 정의는 전역으로 대체됐다. 전체 `get_state`·설정에는 경로·주소 등이 있으므로 그대로 내보내지 않는다. [모델](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/models.md)
- **T12 확장**: `omp skill list --json`과 `get_available_commands`를 대조했다. 프로젝트 Skill을 삭제한 직후 이전 명령은 전역 동명 Skill로 실행됐고, 둘 다 없으면 일반 프롬프트로 전달됐다. 범위·실경로·내용을 다시 확인한다. 루프백 MCP 등록 후 `/mcp test`는 새 주소에 연결됐으나, 비활성화·`/mcp reload` 후에도 기존 세션은 이전 도구를 호출했다. 재시작 후에야 제거됐다. `.omp/AGENTS.md`가 루트 `AGENTS.md`보다 우선했고 `/init`은 생성 지시일 뿐 기존 내용 보존을 보장하지 않았다. [RPC 처리](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/modes/rpc/rpc-mode.ts) · [Skills](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/skills.md) · [MCP](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/mcp-config.md)

### 공식 확장으로 확인한 대안

- **Plan·Todo**: `--extension`의 `registerCommand`, `setActiveTools`, `tool_call`, 계획 제안 도구로 별도 OMP 모드를 시험했다. 생성·수정 후 16단계 전체와 식별자·버전·해시를 대조했다. 거절·취소·이전 응답은 전환하지 않았고 최신 승인 뒤만 도구가 복귀했다. 기준본 미확보 시 쓰기가 차단됐고, 확보한 뒤에도 별도의 일회 승인과 다음 호출의 재승인을 확인했다. `abort`만으로는 대기 승인이 만료되지 않았다. `new_session` 후 확장 내부 상태도 남으므로 전환 시 초기화가 필요하다. 호스트 직접 명령은 우회할 수 있어 앱의 허용 목록이 필수다. `set_todos` 후 추가·재개·완료·포기를 실제 이벤트와 대조했다. 내장 Plan 전환이나 Desktop 인수의 근거는 아니다.
- **미리보기**: 기본 브라우저의 `app`은 CDP 탐색 주소를 요구했고 `target` 선택은 접근 제한이 아니었다. 격리한 두 `WebContentsView`에서 [공식 도구 확장](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/extensions.md)이 요청한 조작을 허용된 뷰의 디버거에만 전달했다. A만 이동·클릭·한글 입력이 반영되고 B는 불변이었다. 허용 전·해제 뒤·전환 뒤 요청, 대상 변조와 응답 재사용은 거부됐다. OMP 내장 브라우저를 같은 뷰에 연결한 시험은 아니다.

### 세션과 실행 경계 추가 시험

Windows 11 x64, OMP 19.6.0, 임시 홈·세션·데몬과 루프백 제공자를 사용했다. 사용자 계정과 설정에는 쓰지 않았다.

- **세션**: `ready`와 `set_session_name`만으로는 파일이 생기지 않았다. `new_session`은 빈 원본도 저장했고, 없는 파일이나 0바이트 원본으로 `switch_session`하면 다른 ID의 파일이 생겼다. `autoResume:true`에서 임시 난수 `--session-id`를 넣어 자동 재개를 막았다. `get_session_lease`는 같은 데몬의 점유만 보였다. 이름 저장 실패 뒤 메모리에만 새 이름이 남았고 한글 150자는 재개 시 52자로 줄었다. [제목 슬롯](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/session/session-title-slot.ts)과 ID·실제 원본을 대조해야 한다.
- **전송**: `--no-tools`에서 `get_state.dumpTools`가 빈 배열이고 실제 모델 요청에 도구가 없었다. 그러나 `@` 참조는 해당 파일 내용을 자동 전달했고 명령형 헤더는 실행됐다. `--config`도 [값 해석](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/config/resolve-config-value.ts)을 막지 못했다. 응답을 보류하고 두 종류의 지시를 각 2건 대기시킨 뒤 `abort`는 4건을 모두 추가 전송했으나 `abort_and_restore_queue`는 4건을 회수하고 다음 요청에도 섞지 않았다.
- **제공자**: 빈 프로필에서 기본 모델이 없으면 부팅 전에 종료됐다. 명시한 카탈로그 모델로 `--offline --no-session --no-tools` 관리 조회 시 로그인 제공자 104개, 사용 가능 모델 0개, 루프백 호출 0건이었다. `authenticated`는 유효성 증명이 아니다. 로컬 vLLM 로그인 취소 응답이 자격 행을 추가한 사례, 자체 서버가 가짜 키를 오류에 반사하자 실제 OMP 로그·JSONL에 원문이 남은 사례가 있다. `auth import -`는 해당 제공자의 API 키 전체를 교체한다. [인증 처리](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/commands/auth.ts)

## 기존 OpenAI 구독으로 보내기 전의 대조

[AT11 기존 인증](../testing/acceptance-tests.md)의 실계정 전송은 보류한다. 별도의 로그인이나 설정 변경을 뜻하지 않는다. 아래는 [19.6.0 태그](https://github.com/can1357/oh-my-pi/tree/f8e5b80af1229795be26731e0904864a0090f3de)와 [19.6.1 태그](https://github.com/can1357/oh-my-pi/tree/5ab17fa19e9128932c8cf8a923704e82870fd913)를 읽은 결과다. 공식 태그와 서명 실행본의 판별 지문은 [연결 기준](../../src/main/runtime.ts)과 일치한다. 이 사실만으로 해당 커밋에서 빌드했다거나 실행본의 통신 방식이 같다고 단정할 수 없다.

| OMP | 공개 태그의 커밋 | Windows 서명 실행본 SHA-256 |
|---|---|---|
| 19.6.0 | `f8e5b80af1229795be26731e0904864a0090f3de` | `691bdc9e554988fdaa74b6337c2f3d7873742452505c7c18a799e71667b3f4a3` |
| 19.6.1 | `5ab17fa19e9128932c8cf8a923704e82870fd913` | `1404178962e67a778da5cbb4d83a4cae92e1e5cd56214caac8cd853fc1435107` |

- 구독 경로의 API는 `openai-codex-responses`다. Desktop의 [전송 조건](../../src/main/omp/chat-options.ts)은 아직 `vllm`과 `openai-completions` 조합만 허용한다. 목록에 모델이 보이는 것과 그 모델로 보낼 수 있는 것은 다르다.
- SSE에서는 기본 재시도 한도가 5라 최초 요청과 합쳐 6번 시도할 수 있다. WebSocket 재시도와 공백 반복 처리는 별도여서 한 번 보내기를 모든 경로에서 단일 요청 또는 최대 여섯 번으로 해석할 수 없다.
- 사용 가능 모델을 받기 전에 레지스트리의 백그라운드 갱신을 기다린다. 로그인 제공자 요청은 제공자 목록 함수를 호출한다. 시작 옵션만으로 시작·목록 조회 때 원격 통신이 없음을 확인하지 못했다.
- **해제 조건**: 실행본의 빌드 출처 확인, 격리 시작·목록·전송에서 다른 제공자 요청, 도구 실행, 자동 재시도·전환이 없다는 근거, 단일 계정과 모델의 직접 확인, 비용 조건과 전송 경계의 별도 심사를 먼저 갖춘다. 그전에는 실계정 전송·원본 인증 변경을 하지 않는다.

**S15 · 연결만으로도 다른 제공자에 요청이 갔다.** [두 서명본에서 각각 한 번 관찰한 결과](../work-log/2026-12-18.md#s15--기존-인증-확인-전-중단)다. 새 시험 홈에서 기본 모델은 `vllm/alpha`, 별도 제공자는 `ollama`로 설정했다. 두 주소와 거절 전용 프록시를 서로 다른 루프백 포트에 두었다. 연결 확인까지 각 판에서 **선택하지 않은 `ollama` 주소에 요청 2건**을 받았다. 헤더·본문은 보관하지 않았으며 OAuth 갱신이나 대화 전송으로 판정하지 않는다. `--offline`이나 기본 모델 지정만으로 대상 제한을 보장할 수 없다. 실계정에서 재현하거나 목록을 열지 않는다.

동일 파일은 한 번만 내려받아 Git 객체 지문을 대조했다. 두 커밋에서 다른 파일은 각각 대조했다. 오른쪽 열의 ‘같음’은 왼쪽과 같은 지문이다.

| 공개 소스 | 첫째 파일 지문 | 둘째 파일 지문 |
|---|---|---|
| [packages/ai/src/api-registry.ts](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/ai/src/api-registry.ts) | `27827f8cc5df279a340301b9c0a37a81bc69e039` | 같음 |
| [packages/ai/src/providers/openai-codex-responses.ts](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/ai/src/providers/openai-codex-responses.ts) | `910b0adbf3e9387d0c04013d339895bfea1ad1cd` | [`1d3c214f2191999e56c60c12af3376b2afedebf7`](https://github.com/can1357/oh-my-pi/blob/5ab17fa19e9128932c8cf8a923704e82870fd913/packages/ai/src/providers/openai-codex-responses.ts) |
| [packages/ai/src/providers/openai-codex-transport.ts](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/ai/src/providers/openai-codex-transport.ts) | `ef23e2ba5e0ee9d38e25cd09da0e61918c5ba60f` | 같음 |
| [packages/coding-agent/src/config/model-registry.ts](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/coding-agent/src/config/model-registry.ts) | `644a5d46992cc5813c8c32a7fea0925cf17d0563` | 같음 |
| [packages/coding-agent/src/main.ts](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/coding-agent/src/main.ts) | `44e9759388e80a3980d14569056f1ebb8e8dfd66` | [`5d1f0df3276dc27aedb8367b807e2db5ba85dbec`](https://github.com/can1357/oh-my-pi/blob/5ab17fa19e9128932c8cf8a923704e82870fd913/packages/coding-agent/src/main.ts) |
| [packages/coding-agent/src/modes/rpc/rpc-mode.ts](https://github.com/can1357/oh-my-pi/blob/f8e5b80af1229795be26731e0904864a0090f3de/packages/coding-agent/src/modes/rpc/rpc-mode.ts) | `de30e0b4f6abf2fda75fb6d88d87571fe7db753a` | 같음 |


## 미검증 범위

- `get_login_providers` 조회는 성공했지만 실제 로그인·로그아웃, 기존 계정·세션 이전은 시험하지 않았다.
- 추가 실측은 개별 프로토콜과 격리된 로컬 서버에 한정된다. Desktop의 대형 전송·긴 대화 성능·복구·MCP·Skills·GUI 접근성, 실제 외부 인증과 원격 패키지 관리는 별도 검증한다.

공식 근거: [19.6.0 RPC 규격](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/rpc.md) · [명령 타입](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/modes/rpc/rpc-types.ts) · [승인 정책](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/approval-mode.md) · [모델 설정](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/models.md)
