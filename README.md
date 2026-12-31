# Liestro (리에스트로)

<p align="center">
  <img src="docs/assets/liestro-doom.gif" width="320" alt="초록 망토를 입고 풍선 3개를 든 로봇, Liestro의 마스코트 둠">
</p>

Liestro는 사용자마다 격리된 개인 서버를 두고, 그 안에서 AI 에이전트에게 일을 맡기는 오픈소스 프로젝트입니다. 작업 지시와 위험한 작업의 승인은 폰에서 합니다. 마스코트 이름은 둠(Doom)입니다.

지금 바로 쓸 수 있는 프로그램은 Liestro의 출발점인 **Particle AI**입니다. 서버 오류나 반복 행동 같은 상황을 감지해 작업 화면을 스스로 바꾸고, 바꾼 화면은 언제든 되돌립니다. 개인 서버와 폰 화면은 개발 중이며 운영 환경에는 아직 쓰지 않습니다.

[English](README.en.md) | [5분 체험](QUICKSTART.md) | [상세 설명](docs/PARTICLE_AI.md) | [Docker 설치](docs/DOCKER.md) | [진행 상황](docs/STATUS.md)

## 폰 화면

에이전트가 코드를 실행하거나 버튼을 누르기 전에 폰에 승인 요청이 올라옵니다. 승인을 눌러야 시작합니다.

| 코드 실행 승인 | 링크 누르기 승인 |
|---|---|
| <img src="docs/assets/phone-approve-run.png" width="320" alt="main.mjs 실행을 승인하거나 거절하는 폰 화면. 코딩 카드에 실행 승인 대기라고 표시됨"> | <img src="docs/assets/phone-approve-click.png" width="320" alt="Learn more 링크를 누르기 전 링크 이름, 열리는 주소, 페이지를 보여 주는 폰 화면"> |

개발 중인 화면이며, 2026년 12월 28일 PC 크롬에서 폰 크기로 찍었습니다. 모델은 정해진 답을 주는 시험용을 썼습니다.

## 실행

API 키와 설정 파일 없이 실행됩니다. 키가 없으면 정해진 답을 내는 모의 모델이 동작합니다.

### Docker

Docker와 Compose v2가 필요합니다. 처음에는 이미지를 빌드하므로 몇 분 걸립니다.

```bash
git clone https://github.com/yehsb123/liestro.git
cd liestro
docker compose up -d
```

http://localhost:3000 을 엽니다. 웹, 런타임, 데이터베이스와 하루 한 번 도는 백업이 함께 실행됩니다.

```bash
docker compose ps       # 상태 확인
docker compose down     # 종료. 데이터는 남습니다
```

집에 둔 장비, 사내 서버, 클라우드에서 같은 파일을 씁니다. 모든 포트는 그 장비 안에서만 열리므로 원격 서버에는 SSH 터널로 접속합니다. 접속 방법, 백업과 복원, 이미지 배포는 [Docker 문서](docs/DOCKER.md)에 있습니다.

### 소스에서 실행

Node.js 22 이상과 pnpm 10이 필요합니다.

```bash
pnpm install
pnpm runtime    # 터미널 1: 런타임, http://localhost:8787
pnpm web        # 터미널 2: 화면, http://localhost:3000
pnpm stop       # 이 레포가 실행한 프로그램 종료
```

실제 모델을 쓰려면 `.env.example`을 `.env`로 복사하고 `ANTHROPIC_API_KEY` 같은 키를 적습니다.

### 문제 해결

| 증상 | 해결 방법 |
|---|---|
| 5432번 포트가 이미 쓰이고 있음 | `.env`에 `DM_PG_PORT=5433`처럼 빈 포트를 적습니다 |
| 화면은 열리는데 서버 모드 연결이 안 됨 | http://localhost:8787/health 가 `"ok":true`로 답하는지 확인합니다 |
| 윈도우에서 `server-core` 테스트가 실패함 | 리눅스 전용 기능을 쓰는 테스트입니다. [Docker로 테스트](#테스트)합니다 |

## 기능별 상태

2026년 12월 28일 기준입니다.

| 기능 | 상태 |
|---|---|
| 상황에 맞춰 화면 바꾸기, 되돌리기, 결정 기록 | 사용 가능 |
| 브라우저 확장으로 작업 상황 읽기 | 사용 가능. 항목마다 동의를 켜고 끕니다 |
| 데스크톱 에이전트, 화면 캡처, 모델의 화면 읽기 | 사용 가능. 모두 직접 켜야 합니다 |
| 개인 서버 실행, 작업 격리 | 개발 중. Docker에서 서버를 실행하고 격리 테스트를 통과했습니다 |
| 폰에서 지시하고 승인하기 | 개발 중. 실제 폰으로는 아직 확인하지 않았습니다 |
| 내 데이터 내보내기와 전체 삭제 | 개발 중. Docker 서버에서 PC 크롬으로 확인했습니다 |
| 서버 브라우저 | 개발 중. 실제 Chromium으로 페이지를 열고 읽는 것까지 확인했습니다 |
| Gmail 로그인 | 개발 중. 실제 Google 계정으로는 아직 확인하지 않았습니다 |
| 가상 데스크톱 | 개발 중. 서버에서 만든 화면을 WebRTC로 폰에 보내는 코드까지 있습니다. 실제 폰이나 브라우저로는 아직 확인하지 않았습니다 |
| 코딩 에이전트 | 개발 중. 파일을 쓰고 문법을 검사한 뒤, 네트워크와 자격증명이 없는 격리된 Worker에서 실행합니다. 실행할 때마다 승인을 받습니다. 실제 모델로는 아직 확인하지 않았습니다 |
| 브라우저에서 목표까지 진행하기 | 개발 중. 한 단계마다 사용자가 판단을 시키고 동작을 승인합니다. 실제 모델로는 아직 확인하지 않았습니다 |
| 작은 웹앱(Space) | 개발 중. 스크립트 없는 페이지까지 만들었습니다 |
| Tailscale로 접속하기 | 개발 중. [설정 방법](docs/TAILSCALE.md)을 썼고 실제 망에서는 아직 확인하지 않았습니다 |

항목별 진행 상황은 [설계 문서의 체크리스트](docs/DESIGN_V2_VIRTUAL_SERVER.md#입빈-동등성-체크리스트)에 있습니다.

## 구조

점선 상자는 개발 중인 부분입니다.

```mermaid
flowchart TD
  phone["폰: 지시, 진행 확인, 승인"]
  pc["사용자 컴퓨터: 브라우저 확장, 데스크톱 에이전트"]

  subgraph control["제어 영역"]
    auth["기기 인증"]
    runtime["런타임: 관찰, 의도 추론, 결정"]
    core["server-core: 작업, 승인, 감사 기록"]
  end

  subgraph work["작업 영역 (사용자마다 하나)"]
    tools["파일, 메모리, 브라우저, 가상 데스크톱"]
    coding["코딩 에이전트, Space"]
  end

  proxy["출구 프록시"]
  net["외부 네트워크"]

  phone --> auth
  pc --> auth
  auth --> runtime
  runtime --> core
  core -->|"시작이 허용된 작업만"| tools
  core -->|"시작이 허용된 작업만"| coding
  tools --> proxy
  proxy --> net

  classDef planned stroke-dasharray: 5 5
  class phone,auth,core,tools,coding,proxy planned
```

| 폴더 | 내용 |
|---|---|
| `apps/web` | 상황에 맞춰 바뀌는 화면 (Next.js) |
| `apps/runtime` | 이벤트를 받아 판단하는 런타임 (Fastify) |
| `apps/extension` | 크롬 확장 |
| `apps/agent` | 데스크톱 에이전트 |
| `packages/server-core` | 개인 서버의 작업, 승인, 격리 |
| `packages/persistence` | 데이터베이스 저장과 개인 서버 실행 |
| `packages/*` | 의도 추론, 권한, 화면 변경 등 런타임의 나머지 부품 |

## 안전 원칙

- 런타임과 화면은 모델이 쓴 코드를 실행하지 않고, 검증된 데이터만 받습니다. 코딩 에이전트가 쓴 코드만 네트워크와 자격증명이 없는 격리된 Worker에서, 매번 승인을 받아 실행합니다.
- 파일 삭제나 버튼 누르기처럼 위험한 작업은 사용자가 승인해야 시작합니다.
- 모든 결정은 기록으로 남고, 바뀐 화면은 되돌릴 수 있습니다.
- 센서는 기본값에서 호스트 이름과 횟수 같은 형태만 보냅니다. 페이지와 화면의 내용은 따로 켜야 읽습니다.

수집 항목은 [개인정보 문서](docs/PRIVACY.md), 데이터를 보관하고 지우는 방법은 [데이터 보안 설계](docs/DATA_SECURITY_V2.md)에 있습니다.

## 서버 규격

1인용 개인 서버의 계획값이며 측정한 값이 아닙니다. 운영체제는 리눅스이고, 모델은 외부 API로 호출한다고 가정했습니다.

| 구분 | CPU | 메모리 | 저장 공간 | 예상 용도 |
|---|---|---|---|---|
| 최소 | 2 vCPU | 4GB | SSD 40GB | 파일, 메모리, 가벼운 브라우저 작업 |
| 권장 | 4 vCPU | 8GB | SSD 80GB | 브라우저와 코딩 에이전트를 함께 사용 |
| 고성능 | 8 vCPU | 16GB | SSD 160GB | 가상 데스크톱과 여러 작업을 함께 사용 |

## 개발

### 테스트

```bash
pnpm test         # 단위 테스트
pnpm typecheck    # 타입 검사
pnpm test:e2e     # 브라우저 테스트. 웹 빌드와 런타임 실행이 먼저 필요합니다
```

개인 서버(`packages/server-core`)는 리눅스 전용입니다. 윈도우와 macOS에서는 컨테이너 안에서 테스트합니다.

```bash
pnpm test:docker              # 단위 테스트
pnpm test:docker --isolation  # 실제 Worker로 격리 테스트
```

### 문서

| 문서 | 내용 |
|---|---|
| [상세 설명](docs/PARTICLE_AI.md) | 센서, 화면 캡처, 이벤트 API, Kafka, 접근 제어 설정 |
| [아키텍처](docs/ARCHITECTURE.md) | 패키지 구조와 의존 방향 |
| [개인 서버 설계](docs/DESIGN_V2_VIRTUAL_SERVER.md) | 구현 순서, 보안 경계, 체크리스트 |
| [서버 설치](docs/INSTALL_SERVER.md) | Docker 없이 systemd로 설치 |
| [의존성](docs/DEPENDENCIES.md) | 고정한 버전, 실행 프로파일, SBOM |
| [설계 결정 기록](docs/adr/) | 결정마다 이유와 영향 |
| [기여 방법](CONTRIBUTING.md) | 코드 규칙과 PR 절차 |

### 작업 절차

GPT가 구조를 설계하고 결과를 감독합니다. Claude는 설계를 코드와 문서로 구현하고, 입빈은 양쪽의 말을 전달하고 테스트와 변경 내용을 검증합니다. 수정은 최대 3라운드까지 합니다.

## 라이선스

[MIT](LICENSE)입니다. `packages/screen-capture-obs`는 OBS Studio를 쓰므로 GPL v2 이상을 따르며, 기본 빌드와 Docker 이미지에는 들어가지 않습니다.
