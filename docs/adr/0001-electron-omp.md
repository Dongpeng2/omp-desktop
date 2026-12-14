# Electron과 설치된 OMP의 프로세스를 분리한다

Windows 우선 개발에서 GUI와 프로세스 제어를 TypeScript로 통일하기 위해 Tauri의 작은 배포 크기보다 Electron의 단일 언어 도구 체계를 택했다. SDK 내장이나 터미널 화면 파싱 대신 별도 `omp --mode rpc-ui` 프로세스와 통신하면 기존 설정과 인증을 재사용하고 도구 승인과 서브 에이전트 이벤트를 구조적으로 받을 수 있다.

대가로 앱과 OMP 버전이 독립적으로 바뀐다. [검증된 제약](../guides/omp-rpc-ui.md)에 따라 시작 시 호환성을 검사하고, 앱이 연 세션의 목록은 Desktop이 관리한다. 메모리와 패키지 비용은 Windows 실측 대상이다.
