# v1.0 기술 스택

[결정 배경](../adr/0001-electron-omp.md) · [런타임 구조](overview.md) · [데이터 소유권](data-model.md)

| 영역 | 선택 | 적용 기준 |
| --- | --- | --- |
| 데스크톱 | Electron, TypeScript strict, electron-vite, pnpm | 단일 저장소와 앱 패키지, main/preload/renderer를 별도 빌드한다. 개발 서버는 개발 중에만 사용한다. |
| 화면 | React, Tailwind CSS, shadcn/ui, Lucide React | [공통 토큰](../design/design-system.md)을 적용하고 필요한 구성 요소만 포함한다. |
| 상태 | React 로컬 상태, Zustand | 패널·세션 선택처럼 화면 간 공유할 상태만 스토어에 둔다. 프로세스와 영속 데이터의 원본은 main이다. |
| 연동 | Node `child_process.spawn`, OMP RPC-UI, Electron IPC, contextBridge, Zod | v1로 시작해 지원 여부와 청크 재조립 검증 후 v2로 협상한다. 실행 파일을 명시하고 셸을 거치지 않는다. 외부 입력은 런타임 검증한다. [IPC](ipc-contract.md)와 [OMP](omp-integration.md)를 구분한다. |
| 영속화 | SQLite, JSON | Electron 내장 Node의 SQLite 지원과 패키징을 먼저 확인한다. 인덱스와 설정을 분리하고 OMP 인증·대화를 복제하지 않는다. |
| 채팅 | react-markdown, remark-gfm, Shiki, TanStack Virtual | 원시 HTML과 외부 리소스 자동 로드를 차단한다. 긴 목록은 가상화하고 강조 처리는 코드 블록 단위로 한다. |
| 개발 도구 | Monaco Editor/DiffEditor, xterm.js, node-pty | 편집기와 터미널은 열 때 로드한다. PTY는 OMP JSONL 채널과 완전히 분리한다. |
| 테스트·분석 | Vitest, React Testing Library, Playwright, TypeScript, Biome | Electron 자동화는 [실험적 지원](https://playwright.dev/docs/api/class-electron)이다. 실제 Windows 창·트레이·설치 동작은 별도 관찰한다. |
| 배포 | electron-builder, GitHub Actions, GitHub Releases | Windows 설치형 EXE·Portable, Stable/Beta. [비공개 검증과 외부 발행의 경계](../specs/operations.md)를 지킨다. |

## 최초 도구 선택 시 고정할 항목

T01에서 지원 중인 Electron과 호환되는 Node·pnpm·빌드 도구 조합을 선택해 `packageManager`, 버전 제약과 lockfile로 고정한다. 네이티브 의존성은 대상 Electron ABI에서 재빌드·패키징하고 설치본에서 PTY와 DB를 연다. 개발 머신에서만 동작하는 전역 패키지에 의존하지 않는다. 실제 선택한 버전은 매니페스트를 기준으로 한다.

Next.js, 독립 HTTP 백엔드, 원격 DB, 자체 LLM 오케스트레이터는 사용하지 않는다. 의존성은 해당 기능을 구현할 때 추가하고 배포 전에 라이선스·서명·업데이트 무결성을 확인한다.
