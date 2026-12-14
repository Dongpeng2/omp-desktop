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

## 미검증 범위

- `get_login_providers` 조회는 성공했지만 실제 로그인·로그아웃, 기존 계정·세션 이전은 시험하지 않았다.
- 대형 `rpc_chunk` 재조립, 긴 대화 성능, 강제 종료 복구, 실제 MCP·Skills·확장, 음성, GUI 접근성은 미검증이다. Git 변경 검토와 파일 탐색기는 이 실험에서 지원 여부를 판정하지 않았다.

공식 근거: [19.6.0 RPC 규격](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/rpc.md) · [명령 타입](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/modes/rpc/rpc-types.ts) · [승인 정책](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/approval-mode.md) · [모델 설정](https://github.com/can1357/oh-my-pi/blob/v19.6.0/docs/models.md)
