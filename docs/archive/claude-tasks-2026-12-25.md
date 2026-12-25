# Liestro 작업 지시 아카이브

2026-12-25 기준 .claude-task-*.md 작업 지시 모음. 레포에 남기는 기록용.

## .claude-task-all.md

Liestro 백로그 전부 구현. 주인님 지시: 오늘 안에 전부, 밤새서.

순서:
1. 기억 전용 worker profile + memory.save/search 도구. 검색 결과는 output-files 저장소에 넣고 outputRef 반환.
2. 서버 프로세스 골격 (HTTP 없이): 시작 시 selectSandbox, reconcile 시작+주기, SIGTERM 정리, fail-closed.
3. 채팅 스트리밍 골격: 토큰 스트림 인터페이스와 첫 토큰 목표, 결정론 정책 게이트 유지.
4. 브라우저 플러그인 최소 실행 경로: 승인 없으면 거부, 세션 격리 계약 유지.

기존 테스트 210개 회귀 없어야 해. 자원 절약: 필요한 테스트만, 파일 변경 최소화.
커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.
기술 이슈 생기면 멈추지 말고 가장 작은 우회로 진행하고 보고해.

## .claude-task-bwrap-fix.md

bwrap 통합 테스트 실패를 고쳐줘.

실패: 9 failed, 1 passed.
오류: bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
이 VM에서는 네트워크 네임스페이스 안 loopback 설정이 막혀 있어. --unshare-net만으로는 되고 loopback을 올리면 실패해.
내 수동 테스트는 bwrap --ro-bind /usr /usr --unshare-user --unshare-net id 가 성공했어.

loopback 없이 동작하게 고쳐줘. 기존 테스트 194개, 타입 검사 25개 회귀 없어야 해.
커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.

## .claude-task-bwrap.md

Liestro 격리 실행기 확장.

배포는 Docker 이미지로 레포에 올릴 수 있게 Dockerfile과 compose를 정리해줘.
테스트와 실제 격리 실행은 bubblewrap(bwrap) 실행기를 추가해서 이 VM에서도 돌게 해줘.
bwrap 실행기: 네트워크 차단, 읽기 전용 시스템, 허용 디렉터리만 쓰기, 비루트, 자원 제한, 호스트·Core DB 접근 차단.
Docker 실행기는 그대로 유지하고, 둘 중 가능한 쪽을 고르는 구조로 해줘.
통합 테스트를 bwrap으로 실제 실행해 증거를 남겨줘.
기존 테스트 184개, 타입 검사 25개 회귀 없어야 해.
커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.

## .claude-task-cdn.md

Liestro 다음 구현: CDN 캐싱 + 남은 공백 메우기. 주인님 지시: 개발 상황 멈추지 마라.

현재: 테스트 299개 통과, 구현 약 60%.
할 일:
1. 정적 파일 CDN 캐싱 계약: Cache-Control, ETag, 해시 파일명, CDN 앞단 설정 문서
2. TLS/프록시 앞단 계약 (Caddy)
3. 세션 간 기억 공유 (소유자 단위)
4. 웹 푸시 계약
5. Chromium 실제 실행 계약 보강, WebRTC 화면 공유 계약 보강

기존 테스트 회귀 없어야 해. 자원 절약.
커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.
막히면 가장 작은 우회로 진행하고 보고해.

## .claude-task-docker.md

Liestro Docker 원클릭 구조. 주인님 지시: 도커로 묶어서 어떤 서버든 환경이든 바로 열 수 있는 구조.

현재 Dockerfile, docker-compose.yml, deploy/Caddyfile 있음.
할 일:
1. docker compose up 한 번으로 전체가 뜨는 기본 프로파일 정리
2. 환경변수 최소화로 .env.example 정리, 자동 생성 가능한 키는 자동 생성
3. 헬스체크, 볼륨, 백업 볼륨, 재시작 정책
4. README에 한 줄 실행 명령과 서버 규격, 온프레미스/클라우드 동일 구조 설명
5. 이미지 태그와 레지스트리 푸시 문서

기존 테스트 회귀 없어야 해. 자원 절약.
커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.

## .claude-task-doom.md

제품 이름을 곁(Gyeot)에서 둠(Doom)으로 바꿔줘. 주인님이 정한 이름이다.

이유: 곁은 이미 비슷한 개인 AI 에이전트 제품이 있다. 둠은 여러 AI 모델과 에이전트를 조종하는 개인 서버라는 느낌이다.

작업:
1. README.ko.md, README.md, docs/DESIGN_V2_VIRTUAL_SERVER.md, docs/STATUS.md, docs/ARCHITECTURE.md, docs/DESIGN_V2.md에서 곁/Gyeot를 둠/Doom으로 바꾼다.
2. 이름의 뜻 설명도 둠에 맞게 고친다. 과장하지 않는다.
3. GPT 감독의 1차 구현 지시를 반영한다.
   - GY-001 기존 TypeScript Core 보존, 기존 테스트 유지
   - GY-002 의존성 명세와 프로파일 정의 문서 추가
   - GY-003 Secret Broker 인터페이스 추가, 평문 비밀 저장과 로그 출력 차단
   - GY-004 Action 단위 정책 검증 강화, 승인 변조·재사용·만료 검증
   - GY-005 감사 이벤트 해시 체인 구현, 수정·삭제·순서 변경 탐지
   - GY-006 데이터 저장 영역과 소유권 정의
   - GY-007 Browser Plugin 계약 정의, 승인 없는 실행 요청 거부
   - GY-008 Worker 격리 명세 정의, Docker 소켓·호스트 접근 금지
   - GY-009 백업·복원 및 삭제 계약 정의, 복원 시 삭제 이력 재적용
   - GY-010 의존성 잠금 및 SBOM 생성 방법 문서화
4. 데이터 보안 설계를 문서에 넣는다. Secret Broker, 암호화, 백업, 삭제, 내보내기, 감사 위조 방지, Chromium+Playwright 브라우저 격리, Xvfb+Openbox 가상 데스크톱을 포함한다.
5. 테스트를 추가하고, 돌릴 수 있으면 돌린다. 못 돌리면 이유를 적는다.
6. 커밋과 푸시는 하지 않는다.
7. .claude-task-*.md와 .particle-harness.md는 건드리지 않는다.

## .claude-task-ls011.md

Liestro LS-011 Security Hardening Gate, 수정 1/3.

기존 GY-001~GY-010 구현을 보존하면서 네 가지 보안 결함을 해결해줘.

1. Identity Binding: 검증된 인증 정보로 Actor Context 구성, 클라이언트 사용자 ID와 역할 신뢰 금지, 사용자·세션·작업·리소스 소유권 검증, 사용자·에이전트·실행 워커 신원 구분.
2. Approval Binding: 승인을 Action ID, 대상 리소스, 실행 인자 해시, 승인자, 정책 버전, 만료 시간에 귀속. 승인 후 변경 시 재승인, 재사용과 동시 중복 실행 원자적 차단, 실행 직전 재검증.
3. Credential Scope: 비밀 원문을 LLM이나 일반 워커에 반환 금지, Secret Broker에서 사용자·작업·도구·목적지·권한 범위 검증, 만료·철회 가능한 단기 실행권한, 범위 보장 못 하는 외부 도구 기본 차단.
4. Executor Isolation: 실행기를 Core와 독립 격리, 일회성 실행권한 검증, 호스트 파일시스템·Docker Socket·Core DB 직접 접근 차단, 격리 못 하면 실제 실행 차단, Mock은 테스트 전용.

테스트 추가: 신원 위조, 다른 사용자 작업 접근, 승인 후 대상·인자 변경, 승인 만료·철회·재사용, 동시 중복 실행, 자격증명 범위 초과, 비밀 로그 노출, 격리 우회, 정책·감사 실패 시 차단, 결과 불명 재시도 방지.

완료 기준: 기존 테스트 128개와 타입 검사 25개 회귀 없음, 신규 보안 테스트 통과, 기존 테스트 삭제·기준 완화 금지, 검증 못 한 항목 완료 표시 금지.
신규 기능 추가 금지. 커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.

## .claude-task-ls012.md

Liestro LS-012 Runtime Security & Reliability, 수정 2/3.

기존 LS-011을 보존하고 순차 구현해줘.
1. 실제 컨테이너 격리: Docker Sandbox Executor, 비루트, 권한 최소화, 읽기 전용 루트, 자원 제한, 허용 디렉터리만 마운트, 호스트·Docker Socket·Core DB 차단, 외부 네트워크 기본 차단, Docker 불가 시 실행 거부, Mock 자동 대체 금지.
2. 공유 저장소 중복 차단: Atomic Claim, Idempotency Key, DB 트랜잭션·Unique Constraint, 동시 Worker 중 하나만 실행권한, 재시작 후 소비 기록 보존, 결과 불명 자동 재실행 금지.
3. 신원·권한 철회: 사용자·기기·세션·에이전트 철회, 미사용 실행권한 무효화, 실행 중 보호 자원 접근 차단과 중단, Fencing Token, 감사 기록.
4. 멈춘 작업 정리: Heartbeat, Execution Lease, 만료·종료·재시작 재조정, 고아 컨테이너·임시 자원 정리, 결과 불명 UNKNOWN, 사용자 데이터·감사 제외.

통합 테스트: 실제 컨테이너 호스트·네트워크 차단, 복수 Worker 경쟁, 재시작 후 중복 차단, 승인 후 철회, 실행 중 철회, Worker 강제 종료 후 Lease 만료·정리, 결과 불명 재실행 방지, Docker 장애 Fail-Closed.

완료 기준: 기존 테스트 167개, 타입 검사 25개 회귀 없음. 신규 테스트 통과. 실제 컨테이너 통합 증거 제출. Skip은 통과 아님.
신규 기능 금지. 커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.

## .claude-task-next.md

주인님 지시: 자원이 제한적이니 효율적으로 개발해줘. 기술 이슈는 너한테 먼저 물어보라는 규칙이 하네스에 들어갔어.

현재 상태: server-core 테스트 194개 통과, 타입 검사 25개 통과. bwrap 통합 테스트는 AppArmor 제한으로 비루트 실행이 막혀 9개 실패. Docker 데몬은 VM 커널 권한으로 못 떠.

다음 직렬 단계 1개를 정해서 구현해줘. 자원 절약: 필요한 테스트만, 파일 변경 최소화.
후보: 서버 프로세스 골격, 채팅 스트리밍, 기억 파일, 브라우저 플러그인 중 가장 작은 것.
기존 테스트 회귀 없어야 해. 커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.

## .claude-task-next2.md

Liestro 계속 개발. 주인님 지시: 계속 개발해주고, 멈추지 마라.

현재: 테스트 329개 통과, 구현 약 68%.
남은 공백:
1. Chromium 실제 실행 Worker 연결
2. WebRTC 화면 전송과 폰 화면
3. Gmail·GitHub 실제 전송 Worker
4. 모델 코드 실행 격리 확인 후 코딩 에이전트 실행
5. 설치 패키지와 온보딩, 백업·복원 실제 경로
6. 입빈 동등성 체크리스트 완료 표시 가능한 항목 정리

기존 테스트 회귀 없어야 해. 자원 절약.
커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.
막히면 가장 작은 우회로 진행하고 보고해.

## .claude-task-output.md

Liestro 다음 단계: task_output 파일 저장소 구현.

outputRef로 결과 저장·읽기·삭제. MemoryFiles의 원자적 쓰기, 0o600, 링크·파이프·과대 파일 거부 패턴 재사용.
테스트: 저장→읽기 왕복, 손상·링크 파일 거부, 상한 초과 거부.
기존 테스트 202개 회귀 없어야 해. 자원 절약: 파일 2개 수준으로 작게.
커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.

## .claude-task-p0.md

Liestro P0 수정. 주인님 지시: 계속 개발, 멈추지 마라.

GPT+Claude 더블체크 결론: 설계 승인, 운영 배포 보류.
P0 순서:
1. 본인 확인 계약: confirmPresence 없으면 승인과 기기 등록 거절, 승인 digest 결합, 기기 목록·끊기
2. 브라우저·데스크톱 세션 단위 잠금
3. egress 세션별 허용 목록과 연결 기록
4. 체크리스트를 코드 있음/단위 테스트/실제 실행 3칸으로 정리

기존 테스트 351개 회귀 없어야 해. 자원 절약.
커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.
막히면 가장 작은 우회로 진행하고 보고해.

## .claude-task-readme.md

곁(Gyeot) README를 꾸며줘.

주인님 요청: "리드미도 잘꾸며줘 우리곁에있으니까!"

조건:
- 제품 이름은 곁(Gyeot)이다. Particle AI에서 시작한 개인 가상 서버형 오픈소스 에이전트다.
- README.ko.md와 README.md 맨 위를 곁 중심으로 다시 쓴다.
- 첫 화면에서 무엇인지, 왜 곁인지, 지금 되는 것과 아직 안 되는 것이 보여야 한다.
- 구조 그림, 서버 규격(최소/권장/고성능), 의존성, 작업 하네스(GPT 설계·감독, Claude 구현, 입빈 중개·검증, 수정 최대 3라운드)를 짧게 넣는다.
- 과장하지 않는다. 안 된 것은 안 됐다고 적는다.
- NO-AI 규칙을 따른다. 한국어 글은 짧고 구체적으로 쓴다.
- 기존 Particle AI 설명은 버리지 말고 아래쪽에 남긴다.
- 커밋과 푸시는 하지 않는다.
- .claude-task-v2.md, .claude-task-readme.md, .particle-harness.md는 건드리지 않는다.

## .claude-task-rest.md

Liestro 나머지 전부 구현. 주인님 지시: 다 구현하라.

현재: server-core 테스트 240개 통과, 구현 약 45%.
남은 것:
1. HTTP 입구: 작업 제출, 승인, 채팅 스트리밍 SSE
2. 실제 모델 어댑터 인터페이스 연결 (Anthropic/OpenAI/로컬, 키는 Secret Broker)
3. 실제 브라우저 드라이버 연결 계약 (Chromium+Playwright, egress proxy 전제)
4. 가상 데스크톱 WebRTC 화면 공유 골격
5. 폰 화면 연동 계약, 예약 작업, 작은 웹앱 생성 골격
6. 입빈 동등성 체크리스트 항목 전부 코드 또는 계약으로

기존 테스트 회귀 없어야 해. 자원 절약: 필요한 테스트만.
커밋·푸시 금지. .claude-task-*.md와 .particle-harness.md 건드리지 마.
막히면 가장 작은 우회로 진행하고 보고해.

## .claude-task-v2.md

Particle AI 재설계 버전 2를 구현해줘.

배경:
- 기존 Particle AI는 컴퓨터 위에 씌우는 AI 레이어다. 관찰, 의도 추론, 인터페이스 변형, 되돌리기, 승인, 감사 기록이 있다.
- docs/DESIGN_V2.md는 모든 앱을 읽고 대신 조작하는 층으로 가는 계획이다. 아직 구현되지 않았다고 적혀 있다.
- 새 방향은 여기에 개인 가상 서버를 더한다. 사용자마다 격리된 서버에서 에이전트가 돌고, 폰은 리모컨이다. 서버 안에 파일, 메모리, 브라우저, 가상 데스크톱, 코딩 에이전트, 작은 웹앱(Space)이 있다.
- 오픈소스로 공개할 수 있는 구조여야 한다. 특정 회사 서비스에 묶지 않는다.
- NO-AI 규칙을 따른다. 한국어 글은 짧고 구체적으로 쓴다.

이번 작업 범위:
1. docs/DESIGN_V2_VIRTUAL_SERVER.md를 새로 쓴다.
   - 목표, 하지 않는 것, 전체 구조 그림, 구성 요소, 데이터 흐름, 보안 경계, 승인 규칙, 배포 방식, 단계별 구현 순서를 담는다.
   - 기존 DESIGN_V2의 센서 4개와 조작 계획을 버리지 말고 가상 서버 구조 안에 배치한다.
   - 라이선스, 동의, 모델이 코드를 내놓는 문제, 테스트 전제 문제를 결정안으로 정리한다. 결정을 미루지 말고 기본안을 고르고 이유를 적는다.
2. 첫 구현 조각을 코드로 만든다.
   - 새 패키지 packages/server-core를 만든다.
   - 서버 세션, 작업, 승인 요청, 감사 기록의 핵심 타입과 순수 로직을 담는다.
   - 위험한 작업은 승인 없이는 실행 상태로 넘어가지 못하게 한다.
   - 모든 상태 변화는 감사 기록으로 남는다.
   - 외부 네트워크, 실제 VM, 실제 브라우저는 이번 범위에 넣지 않는다. 인터페이스만 둔다.
   - 테스트를 함께 쓴다.
3. README.ko.md와 README.md에 v2 방향을 짧게 반영한다. 과장하지 않는다. 아직 안 된 것은 안 됐다고 적는다.
4. 관련 테스트와 타입 검사를 돌리고 결과를 보고한다.

금지:
- 기존 테스트를 깨지 않는다.
- 비밀키, 토큰, 개인 정보를 코드나 문서에 넣지 않는다.
- 커밋과 푸시는 하지 않는다. 작업 트리에 변경만 남긴다.
- .claude-task-v2.md 파일은 건드리지 않는다.

