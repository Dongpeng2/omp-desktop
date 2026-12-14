# ChatGPT·Claude 구독 한도 확인 (R07)

2026-12-14 · Windows · OMP 19.6.0. **두 Provider 모두 조회 성공.** 기존 인증 환경에서 아래 명령의 JSON을 메모리에서 파싱해 필드 존재와 자료형만 확인했다. 계정명·식별자·수치·원본 응답은 기록하지 않는다. 재로그인이나 한도 초기화는 실행하지 않았다. 이 확인은 Desktop 화면·갱신·다중 계정 매칭을 검증한 것이 아니다.

```sh
omp usage --json --redact --no-extensions --provider openai-codex
omp usage --json --redact --no-extensions --provider anthropic
```

**실행 보류**: 위 명령은 필드 확인 이력이며 앱의 자동 실행 절차가 아니다. 19.6.0 [CLI](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/cli/usage-cli.ts#L1821-L1845)는 보고서를 모은 뒤 Provider를 거르고, [캐시](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/ai/src/auth/usage-cache.ts)와 이력도 기록한다. 공급자 인수와 마스킹 옵션만으로 대상 제한·읽기 전용·오류 비노출을 보장하지 못한다. 각 지원 설치본의 공식 경로에서 통신 대상과 자격 증명 확인·갱신, 기록 범위와 오류 반사를 격리 환경으로 입증하고 사용자가 동의하기 전까지 계정 조회는 실행하지 않는다.

## 표시 계약

- 해제 조건을 충족하면 main에서 선택한 OMP 설치본의 `usage`를 프로젝트 밖 중립 폴더에서 실행한다. 허용한 Provider 인수만 전달한다. `usage reset`은 조회나 갱신에 필요하지 않으며 호출하지 않는다. 별도 OAuth 토큰 추출이나 제공자 직접 호출이 필요 없다.
- 두 응답에서 `reports[].provider`, `fetchedAt`, `limits[].id`, `label`, `status`, `amount.remaining`, `amount.remainingFraction`, `amount.unit`, `window.id`, `window.durationMs`, `window.resetsAt`을 확인했다. 한도마다 선택 필드가 다를 수 있다. `remainingFraction`은 0–1 비율이므로 표시할 때만 100을 곱한다. `remaining`은 원 단위 값이다. 사용량과 잔여량, 계정 한도와 컨텍스트, 여러 구간과 공유 한도를 합산하지 않는다.
- `window.resetsAt`은 Unix 밀리초다. `max(0, resetsAt − 현재 시각)`으로 계산한다. 화면이 보일 때 분 단위로 다시 계산하고 마지막 1분은 ‘1분 미만’으로 표시한다. 절전 복귀나 시간대 변경 시 절대 시각에서 다시 계산한다. `resetLabel`이 점진적인 충전을 가리키면 전체 초기화라고 쓰지 않는다.
- 계정별로 `fetchedAt`과 조회 상태를 유지한다. 같은 Provider의 동시 조회를 합치고 계정·세대가 바뀌면 늦은 응답을 폐기한다. 화면이 보이는 동안 최근 조회가 5분 이상 지났을 때 갱신하고, 계정 전환·절전 복귀·사용자 요청에도 갱신한다. 카운트다운 자체는 네트워크를 사용하지 않는다. 만료 시 같은 구간·시각당 한 번만 재조회하며, 이전 보고서가 반복돼도 즉시 재호출하지 않는다. 실패 시 마지막 성공 시각과 오래됨을 표시하고 재시도 간격을 지킨다.
- `--redact`는 마스킹이지 익명성을 보장하지 않는다. 원본 JSON·stderr·계정 정보를 로그·DB·진단이나 렌더러로 넘기지 않는다. main이 검증한 필드와 보고서별 임시 별칭만 사용한다. 마스킹된 접두사, 목록 순서, 모델명으로 활성 계정을 추정하지 않는다. 확실한 연결 근거가 없으면 계정별 보고서만 보여 주고 상태줄은 ‘계정 확인 필요’로 표시한다.

## AT07 경계 사례

1. 두 제공자의 실제 조회에서 수치·단위·구간·시각을 화면과 대조한다. 증거에는 일치 여부만 기록한다. 다른 계정·모델로 전환하면서 늦은 응답이 잘못 붙지 않는지 확인한다.
2. 고정 시계에서 0.32는 32%, 0은 소진, 누락은 미제공이다. 구간 2개와 모델 전용 한도, 초기화 시각 미제공, 점진 충전 라벨을 각각 시험한다.
3. 만료 직전·정각·직후와 절전 복귀를 재현한다. 새 보고서가 도착하기 전 100%로 채우지 않는다. 동일한 만료값·잘못된 JSON·시간 초과·인증 만료·오프라인에서 재조회 루프와 다른 계정의 값 노출이 없어야 한다.

출처: [OMP 19.6.0 UsageReport·UsageWindow](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/ai/src/usage.ts) · [usage JSON 출력](https://github.com/can1357/oh-my-pi/blob/v19.6.0/packages/coding-agent/src/cli/usage-cli.ts) · [수용 기준](../specs/conversation.md)
