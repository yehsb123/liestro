# Liestro (리에스트로)

<p align="center"><img src="docs/assets/liestro-doom.gif" alt="Liestro 마스코트 둠" width="240"></p>

[![CI](https://github.com/yehsb123/liestro/actions/workflows/ci.yml/badge.svg)](https://github.com/yehsb123/liestro/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Liestro는 사용자마다 격리된 개인 가상 서버를 주고, 에이전트가 그 안에서 일하게 하려는 오픈소스 프로젝트입니다. 작업 지시와 위험한 작업의 승인은 폰에서 합니다.

**가상 서버와 폰 화면은 아직 쓸 수 없습니다.** 지금 실행할 수 있는 프로그램은 Liestro의 출발점인 Particle AI입니다. 실험용이며 운영 환경에는 쓰지 않습니다.

[English README](README.md), [퀵스타트 5분 체험](QUICKSTART.md), [설계 문서](docs/DESIGN_V2_VIRTUAL_SERVER.md), [진행 상황](docs/STATUS.md)

## 한 줄로 실행하기

Docker와 Compose v2가 있는 리눅스라면 집에 둔 장비, 사내 서버, 클라우드 어디서나 같은 명령을 씁니다.

```bash
git clone https://github.com/yehsb123/liestro.git && cd liestro && docker compose up -d
```

그다음 http://localhost:3000 을 엽니다. Particle AI와 데이터베이스, 매일 도는 백업이 함께 뜹니다. API 키와 설정은 필요 없습니다. **이미지 빌드와 실행은 아직 시험하지 않았습니다.** 처음 실행할 때 확인할 항목은 [Docker 문서](docs/DOCKER.md)에 있습니다.

온프레미스와 클라우드의 구성은 같고 접속하는 방법만 다릅니다. 모든 포트는 그 장비의 루프백에만 열리므로, 원격 서버라면 먼저 터널을 엽니다.

```bash
ssh -L 3000:localhost:3000 -L 8787:localhost:8787 <서버>
```

`docker compose --profile server up -d` 를 쓰면 Liestro 서버도 뜹니다. 키는 처음 시작할 때 자동으로 만듭니다. 작업을 스스로 격리해야 해서 이 컨테이너만 특권으로 돕니다. `tls` 프로파일은 그 앞에 도메인 두 개를 쓰는 Caddy를 둡니다. 규격은 [아래](#서버-규격)에, 백업과 이미지 태그, 레지스트리에 올리는 방법은 Docker 문서에 있습니다.

## 이름의 뜻

Liestro은 여러 AI 모델과 에이전트에게 일을 맡기고 관리하는 개인 서버에 붙인 이름입니다. 지금은 모델 제공자를 바꿔 쓰는 기능까지 있고, 에이전트를 서버에서 관리하는 기능은 만들 예정입니다.

## 지금 되는 기능과 아직 없는 기능

2026년 12월 25일 기준입니다.

| 기능 | 상태 |
|---|---|
| 상황에 맞춰 화면 바꾸기, 되돌리기, 결정 기록 | 됩니다 |
| 브라우저 확장과 데스크톱 에이전트로 작업 상황 읽기 | 됩니다. 데스크톱 에이전트는 직접 켜야 합니다 |
| 화면 캡처와 모델 읽기 | 됩니다. 둘 다 기본값이 꺼짐입니다 |
| API 키 없이 실행 | 됩니다. 정해진 답을 내는 모의 제공자를 씁니다 |
| 서버 작업, 승인, 감사 기록의 규칙 | `packages/server-core` 에 코드가 있습니다. 런타임에는 연결하지 않았습니다 |
| 자격증명 암호화, 감사 기록 위조 탐지, 격리, 백업과 삭제의 규칙 | 같은 패키지에 코드가 있습니다. 실제 브라우저, 컨테이너, 디스크에는 연결하지 않았습니다 |
| 개인 가상 서버, 폰에서 지시하고 승인하기 | 코드를 썼지만 아직 실행해 보지 않았습니다 |
| 서버 브라우저 | 코드를 썼지만 아직 실행해 보지 않았습니다 |
| 가상 데스크톱 | 아직 볼 수 없습니다. 화면을 만드는 코드는 썼고, 폰으로 보내는 WebRTC 라이브러리는 아직 없습니다 |
| 코딩 에이전트, 작은 웹앱(Space) | 문법 검사, 격리된 Worker 안의 코드 실행, 스크립트 없는 페이지까지 코드를 썼지만 아직 실행해 보지 않았습니다. 모델이 쓴 코드는 네트워크와 자격증명이 없는 Worker에서만, 매번 승인을 받아 실행하도록 만들었습니다 |
| 브라우저나 컴퓨터를 대신 조작하기 | 없습니다 |

## 구조

점선 상자는 아직 없거나, 코드만 쓰고 실행해 보지 않은 부분입니다. 화살표는 완성했을 때의 연결입니다.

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
    coding["코딩 에이전트, Space (따로 격리)"]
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
  class phone,auth,tools,coding,proxy planned
```

파일 삭제나 버튼 누르기처럼 위험한 작업은 사용자가 승인해야 시작하도록 규칙을 짰습니다. 구현 순서와 보안 경계는 [설계 문서](docs/DESIGN_V2_VIRTUAL_SERVER.md)에, 데이터를 보관하고 지우는 방법은 [데이터 보안 설계](docs/DATA_SECURITY_V2.md)에 있습니다.

## 서버 규격

가상 서버를 만들 때 쓸 1인용 계획값입니다. 아직 측정하지 않았으므로 구현한 뒤 실제 사용량에 맞춰 고칩니다.

| 구분 | CPU | 메모리 | 저장 공간 | 예상 용도 |
|---|---|---|---|---|
| 최소 | 2 vCPU | 4GB | SSD 40GB | 파일, 메모리, 가벼운 브라우저 작업 |
| 권장 | 4 vCPU | 8GB | SSD 80GB | 브라우저와 코딩 에이전트를 함께 사용 |
| 고성능 | 8 vCPU | 16GB | SSD 160GB | 가상 데스크톱과 여러 작업을 함께 사용 |

운영체제는 리눅스를 기준으로 합니다. 모델을 외부 API로 부를 때의 규격이며, 서버에서 모델을 직접 돌리는 데 필요한 GPU와 메모리는 넣지 않았습니다. 온프레미스와 클라우드에 같은 규격을 씁니다. 이미지를 빌드할 때는 실행할 때보다 메모리와 디스크를 더 쓰므로, 작은 장비에서는 레지스트리에서 받아 씁니다.

## 의존성

| 구분 | 항목 |
|---|---|
| 지금 실행할 때 필요 | Docker와 Compose v2, 또는 Node.js 20.12 이상과 pnpm 10 |
| 주요 라이브러리 | TypeScript 5, Next.js 15, React 19, Fastify 5, Zod 3 |
| 선택 | PostgreSQL 16, Kafka 3.9, 모델 제공자의 API 키 |
| 가상 서버에 쓸 예정 | Docker Compose, PostgreSQL, Chromium, Playwright, Xvfb, Openbox |

잠긴 버전, 실행 프로파일, SBOM을 만드는 방법은 [의존성 문서](docs/DEPENDENCIES.md)에 있습니다. 실행 방법은 아래 [빠른 시작](#빠른-시작)에 있습니다. 패키지 이름은 아직 `@particle/*` 입니다.

## 작업 하네스

Liestro를 만드는 작업 절차입니다. 제품에 들어가는 기능과는 별개입니다.

| 담당 | 하는 일 |
|---|---|
| GPT | 구조를 설계하고 결과를 감독합니다 |
| Claude | 확정된 설계를 코드와 문서로 구현합니다 |
| 입빈 | 양쪽의 말을 전달하고 테스트와 변경 내용을 검증합니다 |

설계, 구현, 검증, 검토 순서로 진행하고 수정은 최대 3라운드까지 합니다.

## 출발점인 Particle AI

여기부터는 지금 실행할 수 있는 Particle AI의 설명입니다.

컴퓨터 위에 씌우는 **AI 레이어**입니다. 어떻게 일하는지를 관찰해 지금 무엇을 하려는지 항상 추론하고, 무언가 깨지기 전에, 깨지지 않아도 자기 인터페이스를 사용자에게 맞춰 재구성합니다.

AI에게 소프트웨어를 *사용하게* 하는 대신, AI가 소프트웨어 자체가 됩니다.

모든 앱을 읽고 대신 조작한다는 [기존 계획](docs/DESIGN_V2.md)은 Liestro의 설계에 넣었습니다. 그 가운데 창 제목 읽기와 화면 캡처까지 구현했습니다.

## 핵심 아이디어

기존 생성형 AI는 프롬프트를 받아 모델이 응답하는 구조입니다. Particle AI는 대신 다음 루프를 계속 돕니다:

```
관찰 → 이해 → 중요도 평가 → 의도 추론 → 결정
→ 지능 선택 → 능력 선택 → 실행 → 인터페이스 변형(morph)
→ 결과 관찰 → 반복
```

인터페이스는 AI의 **몸**이고, 행동은 AI의 감각입니다. 자리를 비웠다 돌아오면 복귀 요약이 기다리고 있고, 같은 행동을 3번 반복하면 관련 컨텍스트가 작업 옆에 나타나고, 두 파일을 계속 오가면 그 둘이 고정됩니다.

의존하는 서비스가 실패하기 시작하면 통신의 내용이 아닌 *형태*로 읽어 연결 화면이 열리고, 복구되면 스스로 닫힙니다. 빌드 실패와 HTTP 500 같은 에러는 그 가운데 한 경우일 뿐이고, 사용자가 "에러 대시보드 보여줘"라고 말하는 일은 한 번도 없습니다.

되돌리기는 피드백입니다. 같은 종류의 변경을 두 번 닫으면 더 이상 제안하지 않습니다.

감각이 오는 곳은 레이어마다 따로 켭니다. 12계층 가운데 10개는 형태만 읽습니다.

나머지 둘은 내용을 읽고, 둘 다 켜기 전까지는 꺼져 있습니다. 화면 캡처는 적어 둔 앱의 창 안을 읽고, 찍은 그림을 모델이 읽으려면 스위치가 하나 더 필요하며 그 기본값도 꺼짐입니다.

확장의 페이지 구조 계층은 보고 있는 페이지의 제목, 주요 제목, 입력칸 라벨, 버튼 이름을 읽습니다. 입력한 값과 비밀번호나 카드번호가 들어갈 수 있는 칸은 어느 쪽에서도 보내지 않습니다.

| 레이어 | 센서 | 관찰 대상 |
|---|---|---|
| 이 페이지 | `apps/web` | 클릭, 체류, 유휴, 탭 가시성 |
| 브라우저 | `apps/extension` (MV3) | 탭 포커스, 사이트 호스트명, 상호작용 횟수, 통신 형태(옵트인), 보고 있는 페이지의 구조(옵트인) |
| 데스크톱 | `apps/agent` (Node, 옵트인) | 파일 저장(상대 경로), git 브랜치 전환, 테스트와 빌드의 통과와 실패 전이, 앞에 있는 창. `DM_CAPTURE=1` 과 `DM_CAPTURE_APPS` 를 채우면 그 앱 창의 사진, `DM_SCREEN_READ=1` 까지 채우면 그 사진을 모델이 읽은 결과 |

바디는 센서들이 스스로 보고한 내용으로 *지금 무엇을 감지 중인지* 항상 표시합니다.

```
   이 페이지          브라우저                데스크톱
  apps/web        apps/extension (MV3)     apps/agent (옵트인)
  클릭·체류        탭·호스트·통신 형태        파일 저장·git 브랜치
  유휴·복귀        (옵트인)                  테스트/빌드 전이
      │                  │                        │        기본값에서는
      └────────── 순서 보존·직렬화된 이벤트 ───────┘        형태만 보냅니다
                             ▼
                ┌─ Particle AI 런타임 (로컬) ────┐
                │ 월드 모델 → 유의성             │   모든 결정 감사 가능,
                │ → 의도(상시) → 두뇌            │   모든 변형 되돌리기 가능,
                │ → 권한 → 능력                 │   이벤트 소싱 리플레이
                │ → 모프 가드 → 재조정           │
                └───────────────┬───────────────┘
                                ▼
                     바디 (apps/web / 사이드패널)
              무언가 깨지기 전에 스스로 재구성하고,
              닫기에서 배우고, 감지 중인 것을 정직하게 표시
```

안전을 보장하는 가드레일:

- 모델은 **검증된 UI 데이터**(`UIBlueprint` / `UIPatch`)만 내보내며, 실행 가능한 코드는 절대 생성하지 않습니다.
- **Morph Guard**가 UI가 튀지 않도록 막습니다. 쿨다운, 머무른 시간, 포커스 보호, 미저장 작업 보호입니다.
- 모든 변형은 되돌릴 수 있고, 모든 결정은 감사할 수 있습니다.
- 전체가 **결정론적 mock 모드**로 API 키 없이 돌아갑니다.
- 프로바이더는 추상화되어 있어 Anthropic, OpenAI, 로컬 모델을 코어 수정 없이 교체할 수 있습니다.
- 반복되는 상황은 **패턴으로 감지**되어 재사용 템플릿 후보로 제안됩니다(자동 변형은 하지 않음).

![확장 사이드패널에 뜬 바디 화면 (다크)](docs/store/sidepanel-dark.png)

## 빠른 시작

```bash
pnpm install
pnpm test          # 유닛/통합 테스트
pnpm web           # http://localhost:3000 (다른 포트: pnpm --filter @particle/web start -- -p 4000)
pnpm runtime       # http://localhost:8787 (connected 모드용 백엔드 런타임)
pnpm stop          # 이 레포가 띄운 3000, 8787, 에이전트, compose DB 를 끔
```

API 키가 필요 없습니다. 기본은 결정론적 mock 프로바이더입니다.

실제 프로바이더를 켜려면 `.env.example`을 `.env`로 복사하고 키 줄(`ANTHROPIC_API_KEY` 등)의 `#` 을 지운 뒤 값을 넣으세요. 서버는 자동으로 실제 두뇌를 사용하며 `GET /api/brain`에서 활성 프로바이더를 확인할 수 있습니다.

## 화면에서 확인하기

1. `pnpm web` 을 띄우고 **http://localhost:3000**(또는 4000)을 엽니다.
2. 우측 Simulation Lab 에서 `HTTP 500` 을 누르면, 아무 요청도 하지 않았는데 런타임이 인시던트 워크스페이스로 스스로 변형합니다. 에디터의 미저장 작업은 보존됩니다.
3. `Service recovered` 를 누르면 개발 화면으로 돌아오고, `Undo last morph` 로 되돌립니다.
4. `High CPU` 와 `Critical alert` 는 현재 맥락과 무관하므로 모프가 일어나지 않습니다.
5. Developer mode 를 켜면 이벤트 트레이스, 월드 상태, 결정, 메모리, 감사 기록이 보입니다. 결정론을 확인하는 `Replay & verify` 버튼도 여기 있습니다.
6. Runtime 토글을 local 에서 server 로 바꾸면, `pnpm runtime` 이 떠 있을 때 백엔드 WebSocket 의 `ui_patch` 로 UI 가 변형됩니다.
7. 상단 AI 상태 칩을 누르면 AI 가 무엇을 관찰하고 계획하는지, 왜 바꿨는지 팝오버로 보입니다.
8. 변형 기록 스트립의 단계를 누르면 그 이전으로 여러 단계 되돌립니다. 새로고침해도 이벤트 로그 재생으로 세션이 복원됩니다.
9. `Vulnerability found` 는 CVE 테이블이 있는 보안 경보 레이아웃과 의존성 업데이트 승인 흐름을 띄웁니다.
10. 우측 상단의 지구본 버튼으로 전체 UI 언어를 한국어와 English 사이에서 바꿉니다.

## 브라우저 확장 (Concept v2)

Particle AI는 한 페이지가 아니라 **브라우저 전체에 씌우는 레이어**입니다. `apps/extension`(MV3)이 탭 포커스, 이동한 사이트의 호스트명, 상호작용 횟수, 유휴 시간을 감지하고, 어떤 사이트에서든 사이드 패널에 바디를 띄웁니다.

통신의 *형태*는 옵트인입니다. 호스트와 상태코드, 지연시간만 보내고 경로와 쿼리, 본문은 보내지 않습니다.

```bash
pnpm --filter @particle/extension build   # -> apps/extension/dist
pnpm dev                                  # 런타임 :8787 + 바디 :3000 (또는 터미널 두 개에서 `pnpm runtime` / `pnpm web`)
```

1. `chrome://extensions` 에서 개발자 모드를 켜고 **압축해제된 확장 프로그램 로드** 로 `apps/extension/dist` 를 올립니다.
2. 확장 아이콘을 누르면 사이드 패널이 `http://localhost:3000/?connect=1&session=ext` 로 열리고 런타임에 자동으로 연결됩니다.
3. 아이콘을 우클릭해 옵션을 열면 감지 레이어마다 동의를 켜고 끕니다.

자세한 내용: [`apps/extension/README.md`](apps/extension/README.md), [`docs/CONCEPT_V2.md`](docs/CONCEPT_V2.md)

## 데스크톱 에이전트 (옵트인)

`apps/agent`는 감지를 에디터와 터미널까지 넓히고, 여기서도 형태만 봅니다. 파일을 **저장**한 사실(상대 경로만)과, 파이프로 받은 출력에서 테스트와 빌드가 통과에서 실패로, 실패에서 통과로 바뀐 전이입니다.

같은 파일을 반복 저장하면 막혀 있다는 컨텍스트 카드가, 테스트가 실패하면 테스트 실패 레이아웃이 작업 옆에 나타나고 다시 통과하면 스스로 사라집니다.

```bash
DM_WATCH_PATHS=. pnpm agent      # 파일 저장 감지
pnpm test 2>&1 | pnpm agent      # 실행 결과 전이 감지 (출력은 그대로 터미널에 표시)
```

바디: `http://localhost:3000/?connect=1&session=desktop`. 자세한 내용: [`apps/agent/README.md`](apps/agent/README.md)

## 화면 캡처 (기본 꺼짐)

에이전트의 창 감시는 윈도우 접근성 창구로 창을 읽는데, 그 프로그램이 답할 때만 됩니다. 윈도우 11에서 확인한 결과입니다.

한셀은 메뉴와 버튼 이름이 전부 나옵니다. 카카오톡은 이름 없는 상자 6개만 나오고 대화 목록도 메시지도 나오지 않습니다. 답하는 함수를 만들어 두지 않았기 때문입니다.

그런 창은 그림으로 읽는 수밖에 없습니다. `packages/screen-capture` 는 창 하나를 찍어 png 로 씁니다. 손으로 한 장 찍는 방법입니다.

```bash
DM_CAPTURE=1 pnpm --filter @particle/screen-capture exec tsx src/bin.ts --app KakaoTalk
```

센서로 쓰는 방법은 데스크톱 에이전트의 화면 계층입니다. 스위치 두 개와 앱 목록이 필요합니다.

```bash
DM_WATCH_WINDOWS=1 DM_CAPTURE=1 DM_CAPTURE_APPS=KakaoTalk pnpm agent
```

목록에 적은 앱 창에 들어가 있는 동안 앱당 최대 1분에 한 장을 찍고, 적지 않은 프로그램의 창은 찍지 않습니다. 아무 설정도 안 하면 저장소는 지금까지와 똑같이 동작합니다.

찍은 그림은 파일 이름으로만 돌아다닙니다. 픽셀은 찍은 컴퓨터의 `DM_CAPTURE_DIR`(비어 있으면 임시 폴더)에 직접 지울 때까지 남습니다. 런타임에는 사진을 찍었다는 사실과 어느 앱인지, 파일 위치가 갑니다(`sensor.captured_window`).

계층이 도는 동안 바디는 `screen: KakaoTalk` 처럼 어느 앱을 찍는지까지 표시하고, 이 계층의 동의 문구를 함께 보여줍니다. 결정 근거는 [`docs/CONSENT_V2.md`](docs/CONSENT_V2.md), 자세한 내용은 [`apps/agent/README.md`](apps/agent/README.md) 입니다.

## 찍은 그림을 모델이 읽기 (스위치 하나 더, 역시 기본 꺼짐)

```bash
DM_WATCH_WINDOWS=1 DM_CAPTURE=1 DM_CAPTURE_APPS=KakaoTalk DM_SCREEN_READ=1 pnpm agent
```

`DM_SCREEN_READ` 를 켜면 찍은 그림을 모델에 넘겨 읽힙니다. 모델은 검증된 데이터를 돌려줍니다. 창이 어떤 상황인지(`messaging`, `error`, `waiting` 등 정해진 낱말 하나), 한 문장 요약, 주제 몇 개, 사람을 기다리는 중인지, 얼마나 확신하는지입니다.

이 결과가 `sensor.screen_read` 로 갑니다. 모델이 줄글로 답하거나 정해지지 않은 낱말을 쓰면 읽기 결과는 없고 아무것도 보내지 않습니다. 스키마는 `packages/contracts/src/screen.ts` 입니다.

캡처와 스위치를 따로 둔 이유는 동의할 대상이 다르기 때문입니다. 픽셀이 디스크를 떠나는 지점이 여기입니다.

API 키가 없으면 결정론적 모의 제공자가 읽고, 그 제공자는 픽셀을 보지 않으므로 그림은 컴퓨터 밖으로 나가지 않습니다. 키가 있으면 그 제공자에게 그림이 갑니다.

에이전트는 시작할 때 어느 제공자가 읽을 수 있는지 한 줄로 알리고, 한 장을 읽을 때마다 실제로 읽은 제공자를 알립니다. `DM_SCREEN_READ` 를 지우면 그림은 찍히기만 하고 아무도 읽지 않습니다.

## 이벤트 보내기

`POST /api/events` 는 그 이벤트 하나로 루프 전체를 돌립니다. 월드, 중요도, 의도, 모델 호출, 권한, 능력, 모프까지 끝낸 뒤에 결과를 돌려줍니다. 바디가 원하는 동작이고 지금도 기본값입니다.

센서는 그 답을 읽지 않습니다. 확장과 데스크톱 에이전트는 방금 관찰한 것을 보고할 뿐인데 루프가 끝날 때까지 연결을 붙잡고 있었습니다.

모델 호출 한 번이 느리면 그동안 센서가 멈춥니다. 그래서 둘 다 `?wait=0` 으로 보냅니다.

| 요청 | 응답 |
|---|---|
| `POST /api/events` | `200`. 월드 상태, 결정, 모프를 그대로 돌려줍니다 |
| `POST /api/events?wait=0` | `202 {"accepted":true,"eventId":"...","dropped":0}`. 이벤트는 앞선 것들 뒤에서 실행됩니다 |
| `POST /api/events?wait=0` + 형식이 틀린 이벤트 | `400`. 답을 기다리지 않아도 형식이 틀렸다는 사실은 그 자리에서 알려 줍니다 |

철자는 `?wait=0` 하나입니다. `wait=false` 는 쓴 사람에게 "기다리지 마라"로 읽히므로 추측하지 않고 거절합니다.

`dropped` 는 그 세션에서 런타임이 시작 후 버린 이벤트 수입니다. 답을 기다리지 않는 보내는 쪽에 남은 유일한 통로입니다.

루프가 이벤트를 돌렸든 버렸든 202 는 똑같이 오기 때문입니다. 센서 둘 다 이 수를 보고 올라가면 한 줄 알립니다.

어느 쪽이든 한 세션의 이벤트는 받은 순서대로 한 번에 하나씩 실행됩니다. 루프는 직전 이벤트가 남긴 믿음 위에 다음 이벤트를 접어 넣기 때문에, 둘이 동시에 돌면 어느 모델 호출이 먼저 답했는지에 따라 바디가 달라집니다. 세션끼리는 서로를 기다리지 않습니다.

| 설정 | 기본값 | 의미 |
|---|---|---|
| `DM_EVENT_QUEUE_MAX` | `100` | 한 세션에서 대기할 수 있는 이벤트 수. 넘으면 오래된 이벤트부터 버립니다 |

밀리면 오래된 이벤트부터 버리고, 버렸다는 사실을 드러냅니다. 해당 세션의 기록에 `events_dropped` 가 남고(`GET /api/sessions/:id/decisions`), 거기에 버려진 이벤트 id 와 그 세션의 누계가 함께 적힙니다.

런타임 로그에 한 줄이 남고, `/health` 의 `queue: { waiting, dropped, queueMax }` 에 전체 누계가 보이고, 모든 202 응답에 `dropped` 가 실립니다.

기다리던 호출자는 `503` 을 받습니다. 실행된 척하는 `200` 을 받지 않습니다.

세션이 잃은 수는 큐보다 오래 삽니다. 큐는 세션이 조용해지는 순간 버려지지만 누계는 남습니다.

가장 최근에 무언가를 잃은 세션 1,000개까지 기억합니다. 세션 이름은 바깥에서 오는 값이라 이름마다 두는 숫자에도 상한이 필요합니다.

## 이벤트가 지나가는 통로 (카프카, 선택)

무언가를 관찰한 센서와 그것을 믿음으로 접어 넣는 루프 사이에 부품이 하나 있습니다. `packages/event-bus` 입니다.

기본값에서 이 통로는 아무것도 아닙니다. 이벤트를 통로에 넣는 일이 곧 같은 프로세스 안에서 루프를 부르는 일이고, 설치할 것도 브로커도 없습니다. 위에 적은 동작은 전부 그대로입니다.

`DM_EVENT_BUS=kafka` 를 주면 같은 두 끝이 프로듀서와 컨슈머가 됩니다. 런타임은 HTTP 로 받은 이벤트를 토픽에 넣고 같은 토픽에서 다시 꺼내 루프에 넣습니다. 파티션 키는 세션 이름이라서 한 세션의 이벤트는 한 파티션에 모이고 넣은 순서대로 나옵니다.

| 설정 | 기본값 | 의미 |
|---|---|---|
| `DM_EVENT_BUS` | `inproc` | `inproc` 또는 `kafka`. 다른 철자는 시작하면서 멈춥니다 |
| `DM_KAFKA_BROKERS` | `127.0.0.1:9092` | 쉼표로 구분한 `host:port` 목록 |
| `DM_KAFKA_TOPIC` | `digital-matter.events` | 이벤트를 넣고 꺼내는 토픽 |
| `DM_KAFKA_GROUP_ID` | `digital-matter-runtime` | 이 런타임이 들어가는 컨슈머 그룹 |
| `DM_KAFKA_SSL` | *(꺼짐)* | 브로커와 TLS 로 연결 |
| `DM_KAFKA_SASL_MECHANISM` | *(비움)* | `plain`, `scram-sha-256`, `scram-sha-512` 중 하나. 3개 설정은 함께 씁니다 |
| `DM_KAFKA_SASL_USERNAME` | *(비움)* | 런타임이 접속할 사용자 |
| `DM_KAFKA_SASL_PASSWORD` | *(비움)* | 그 비밀번호. 환경변수로만 받고 로그와 오류 메시지에는 절대 찍지 않습니다 |

**토픽에 쓸 수 있는 사람이 이 런타임에 이벤트를 넣을 수 있는 사람입니다.** 토픽은 같은 루프로 들어가는 두 번째 문입니다. 이벤트 계약에 맞는 메시지는 그대로 실행되고, 그 문에서는 `DM_INGEST_TOKEN` 을 묻지 않습니다. 그 토큰은 HTTP 를 지키는 값입니다.

경계는 브로커입니다. 공유 브로커를 쓸 거면 SASL 과 TLS 로 인증하고 토픽 쓰기 ACL 을 런타임 프로듀서로 좁혀야 합니다. compose 가 띄우는 브로커는 누구인지 묻지 않기 때문에 `127.0.0.1` 에만 열어 두었습니다.

`DM_INGEST_TOKEN` 으로 HTTP 호출자를 막아 둔 런타임이 이 기계 바깥의 브로커를 보면서 인증도 하지 않으면 아예 뜨지 않습니다. 앞문은 잠그고 뒷문은 열어 둔 상태는 잠그지 않은 것보다 나쁩니다. 토큰을 설정한 사람은 잠겨 있다고 믿기 때문입니다.

`kafkajs` 는 이 저장소의 의존성이 아닙니다. 통로를 켠 뒤에야 동적으로 불러오므로 기본 설치는 받지 않고 기본 빌드는 import 하지 않습니다.

런타임은 시작할 때 토픽이 있는지 확인하고 없으면 만듭니다. 파티션 수와 복제 수는 브로커 기본값을 씁니다.

없는 토픽을 구독한 컨슈머는 "this server does not host this topic-partition" 를 받고 거기서 멈추기 때문입니다.

```bash
pnpm add -w kafkajs                        # 카프카를 쓸 때만 필요한 의존성 1개
docker compose --profile kafka up -d kafka # apache/kafka:3.9.0, 1노드, KRaft, 볼륨 없음
DM_EVENT_BUS=kafka pnpm runtime
docker compose --profile kafka down        # 다시 내립니다
```

compose 에는 누구인지 묻는 브로커가 1개 더 있습니다. 이름을 불러야 뜨고, 루프백에서 SASL/PLAIN 으로 사용자 1명을 받습니다. "런타임이 인증한다"를 믿는 대신 눈으로 보기 위한 브로커입니다.

```bash
docker compose --profile kafka-sasl up -d kafka-sasl   # 127.0.0.1:9094, 사용자 runtime, 비밀번호 dm
DM_EVENT_BUS=kafka DM_KAFKA_BROKERS=127.0.0.1:9094   DM_KAFKA_SASL_MECHANISM=plain DM_KAFKA_SASL_USERNAME=runtime DM_KAFKA_SASL_PASSWORD=dm pnpm runtime
docker compose --profile kafka-sasl down               # 다시 내립니다
```

`SASL_SSL` 이 아니라 `SASL_PLAINTEXT` 입니다. 비밀번호가 루프백 소켓을 평문으로 지나가는데, 그 자리는 평문이어도 되는 유일한 자리입니다. 공유 브로커의 리스너는 `SASL_SSL` 이고 런타임에는 `DM_KAFKA_SSL=1` 을 같이 줍니다.

비밀번호가 맞지 않으면 런타임은 멈춥니다. 이때 메시지는 브로커가 로그인을 거절했다고 말하고, 이미 떠 있는 브로커를 띄우라고 하지 않습니다.

비밀번호는 이 메시지에도 로그에도 나오지 않습니다.

```
Error: DM_EVENT_BUS=kafka reached the broker at 127.0.0.1:9094, and it refused this runtime's
login as runtime over plain: SASL PLAIN authentication failed: Authentication failed: Invalid
username or password. Check DM_KAFKA_SASL_USERNAME and DM_KAFKA_SASL_PASSWORD against what the
broker was given, and DM_KAFKA_SSL against what the listener speaks.
```

`kafkajs` 가 없거나 브로커가 응답하지 않으면 런타임은 무엇이 없는지 말하고 멈춥니다. 안쪽 통로로 되돌아가는 일은 없습니다. 카프카를 달라고 한 사람에게 조용히 다른 것을 주면, 그 사람은 아무것도 쓰이지 않는 토픽을 보면서 자기 이벤트가 거기 있다고 믿게 됩니다.

```
Error: DM_EVENT_BUS=kafka could not reach a broker at 127.0.0.1:9099: Connection error:
connect ECONNREFUSED 127.0.0.1:9099. Start one (docker compose --profile kafka up -d kafka)
or unset DM_EVENT_BUS.
```

이벤트 하나가 끝까지 가는 것을 보려면 이렇게 합니다.

```bash
curl -s -XPOST 'http://127.0.0.1:8787/api/events' -H 'content-type: application/json' \
  -d '{"id":"demo-1","sessionId":"live-demo","timestamp":"2026-10-22T02:30:00.000Z","source":"development","type":"development.server_error","severity":"critical","payload":{"status":500}}'
# {"accepted":true,"eventId":"demo-1","deliveredTo":"kafka","topic":"digital-matter.events"}

curl -s http://127.0.0.1:8787/api/sessions/live-demo/state   # 컨슈머가 돌린 결과로 문제가 열려 있습니다
docker exec dm-kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server 127.0.0.1:9092 \
  --topic digital-matter.events --from-beginning --timeout-ms 5000 --property print.key=true
# live-demo	{"id":"demo-1","sessionId":"live-demo",...}
```

**런타임 1개가 그룹 1개를 씁니다.** 컨슈머 그룹은 여러 워커가 토픽 하나를 나눠 읽는 방식이고, 런타임은 워커가 아닙니다. 런타임이 세션의 이벤트로 만드는 것은 자기 메모리에 있는 믿음이고, 브로커는 한 세션의 파티션을 그룹 안의 한 명에게만 줍니다.

compose 브로커로 직접 확인했습니다. 런타임 2개를 같은 그룹에 붙이고 첫 번째 런타임에 세션 6개를 보냈더니 3개는 첫 번째가, 3개는 두 번째가 접었습니다.

리밸런스로 세션 하나가 옮겨 가자 그 사람이 한 일의 수가 3에서 1로 내려갔습니다. 두 런타임 모두 떠 있었고 둘 다 응답했으며, 각자 절반을 보지 못했습니다.

그래서 두 번째 런타임은 그룹에 누가 있는지 브로커에 묻고, 이미 있으면 뜨지 않습니다.

```
Error: DM_EVENT_BUS=kafka will not join the consumer group digital-matter-runtime: 1 member(s)
are already in it (digital-matter-runtime-bcff0b3e-…). ...
Stop the other runtime, or give this one a topic and a group of its own with DM_KAFKA_TOPIC and
DM_KAFKA_GROUP_ID.
```

이 검사는 자물쇠가 아니라 울타리입니다. 런타임 2개를 같은 순간에 띄우면 둘 다 빈 그룹을 볼 수 있고, 브로커가 예전 멤버를 아직 지우지 않은 사이에 재시작하면 자기 자신을 봅니다.

재시작 쪽은 같은 답이어야 맞습니다. 그 멤버가 아직 파티션을 들고 있기 때문입니다.

브로커가 그룹을 알려 주지 않으면 검사하지 않고 그대로 뜨되, 검사하지 않았다는 사실을 로그에 남깁니다. 검사에 필요한 권한 하나 때문에 아무와도 그룹을 나눠 쓰지 않는 런타임을 멈출 이유는 없습니다.

**같은 이벤트가 두 번 올 때.** 브로커는 적어도 한 번 전달합니다. 컨슈머가 재시작하거나 그룹이 리밸런스하면 이미 처리한 메시지를 다시 받습니다. 한 프로세스 안에서는 없던 일이고, 관찰 1건을 두 번 접으면 작은 오차로 끝나지 않습니다.

행동 수치는 사람이 움직인 속도의 2배로 올라가고, 반복 판단은 한 걸음 일찍 임계를 넘고, 기록에는 같은 이벤트가 2줄로 남습니다. 그래서 런타임은 세션별로 이미 접은 이벤트 id 를 기억해 두 번째 사본을 넘깁니다.

넘겼다는 사실은 버린 이벤트와 같은 자리에 적습니다. 그 세션 기록의 `event_duplicate` 레코드(`GET /api/sessions/:id/decisions`)와 런타임 로그 한 줄입니다.

큐가 가득 차서 버린 이벤트는 다시 잊습니다. 그 이벤트는 접힌 적이 없고, 브로커가 돌려주는 사본이 마지막 1개이기 때문입니다.

기억하는 양에는 상한이 있습니다. 가장 최근에 이벤트를 보낸 세션 500개마다 이벤트 id 1,000개까지이고, 오래된 것부터 잊습니다. 이 기억은 프로세스의 것이라 재시작을 넘지 못하고(그 구간은 그룹이 커밋한 오프셋이 정합니다), 기억보다 오래된 이벤트는 다시 접힙니다.

**호출하는 쪽에서 달라지는 것.** 중간에 브로커가 있으면 루프의 결과는 그 메시지를 꺼내 간 런타임의 것이고, 이 런타임에는 돌려줄 답이 없습니다. 그래서 `200` 과 월드 상태로 답하던 요청이 `202` 와 "어디로 보냈는지"로 바뀝니다. 빈 월드 상태를 돌려주면 이 세션에 아무 문제가 없다는 뜻으로 읽히기 때문입니다.

| 요청 | 기본값 (`inproc`) | `DM_EVENT_BUS=kafka` |
|---|---|---|
| `POST /api/events` | `200` + 월드 상태, 모프, 결정 | `202 {"accepted":true,"eventId":"…","deliveredTo":"kafka","topic":"…"}` |
| `POST /api/events?wait=0` | `202 {"accepted":true,"eventId":"…","dropped":0}` | `202 {"accepted":true,"eventId":"…","deliveredTo":"kafka"}` |
| `POST /api/sim/:id/:key` | `200` + 월드 상태, 모프 | 위와 같은 `202` |
| 형식이 틀린 이벤트 | `400` | `400`. 토픽에 넣기 전에 거절합니다 |
| 이미 접은 이벤트 | `200 {"accepted":true,"eventId":"…","duplicate":true}` | 꺼내 간 런타임이 사본을 넘기고 그 세션 기록에 남깁니다 |
| 루프가 버린 이벤트 | `503` | 꺼내 간 런타임이 그 세션 기록과 자기 로그에 남깁니다. 보낸 쪽은 이미 답을 받은 뒤입니다 |

카프카 모드의 응답에서 `dropped` 는 일부러 뺐습니다. 그 숫자는 이 런타임의 레인이 버린 수인데, 브로커로 보낸 쪽의 이벤트는 그 레인에 들어온 적이 없습니다.

**시뮬레이션 랩**(`apps/web`)은 카프카 모드에서도 그대로 동작하고 그대로 그립니다. 다만 응답이 아니라 웹소켓으로 그립니다. 버튼은 월드 상태가 없는 `202` 를 받고, 모프와 월드 상태와 승인과 기록은 이벤트를 꺼내 간 런타임이 방송할 때 도착합니다.

랩에서 응답으로만 오던 2가지는 카프카 모드에서 보이지 않습니다. 가드가 모프를 붙잡은 이유 표시와, 클릭에서 합쳐 오던 패턴 제안입니다. 바디가 그리는 것 자체는 달라지지 않습니다.

테스트에는 브로커가 필요 없습니다. 순서와 실패와 닫기는 `packages/event-bus/src/kafka.test.ts` 에서 가짜 통로로 고정했습니다. 실제 브로커를 쓰는 `kafka.live.test.ts` 는 `DM_KAFKA_LIVE=1` 일 때만 돕니다.

## 런타임 접근 제어

런타임은 당신이 한 일의 형태 기록을 갖고 있으므로 기본적으로 **당신에게만** 응답합니다:

| 설정 | 기본값 | 의미 |
|---|---|---|
| `DM_HOST` | `127.0.0.1` | 바인드 주소. LAN에 노출하려는 경우에만 `0.0.0.0` |
| `DM_ALLOWED_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | 읽기/쓰기가 허용된 브라우저 출처. `chrome-extension://`은 항상 허용이고, 그 외 페이지는 CORS 허용 없이 403 |
| `DM_INGEST_TOKEN` | *(비움)* | 선택 공유 비밀. 설정하면 모든 읽기와 쓰기에 `x-particle-token` 이 필요하고(WS는 `?token=`), 확장은 옵션 페이지에서, 에이전트는 같은 환경변수로 전달합니다 |

토큰은 HTTP 를 지킵니다. `DM_EVENT_BUS=kafka` 를 켜면 토픽이 같은 루프로 들어가는 두 번째 길이 되고, 그 길은 브로커가 지킵니다. 토큰으로 호출자를 막아 둔 런타임이 인증하지 않는 바깥 브로커를 보고 있으면 뜨지 않습니다.

읽기는 세션을 생성하지 않으므로 임의의 id로 실제 세션을 밀어낼 수 없습니다. "형태만"은 10개 계층에서 강제되며, 런타임은 바디와 확장, 토큰 보유자를 신뢰합니다.

내용을 읽는 두 계층은 그 밖에 있습니다. 화면 계층은 켜고 앱을 적기 전까지 꺼져 있다는 사실과 그림이 런타임으로 가지 않는다는 사실이 강제 수단이고, 그림을 모델에 넘기려면 스위치가 하나 더 필요하며 끄면 그림은 디스크에만 남습니다.

페이지 구조 계층은 켜기 전까지 꺼져 있다는 사실과 보내는 이름의 개수와 길이 상한, 비밀번호와 카드 칸을 아예 빼는 규칙이 강제 수단입니다.

## 데이터 영속화 (선택)

`DATABASE_URL`이 설정되면 이벤트와 스냅샷이 Postgres(Drizzle + postgres-js)에 저장됩니다. 비어 있으면 인메모리 저장소와 결정론적 리플레이로 동작합니다.

코드를 고칠 때는 서비스 이름을 적어 Postgres만 띄우고, 런타임과 웹은 터미널에서 실행합니다. 이름 없이 `docker compose up -d` 를 쓰면 [전체](#한-줄로-실행하기)가 뜨고 3000번과 8787번 포트도 씁니다.

```bash
docker compose up -d postgres    # 시작 (postgres:16-alpine, CI와 같은 이미지와 설정입니다)
docker compose down              # 중지, 이름 있는 볼륨 dm_pgdata에 데이터가 남습니다
docker compose down -v           # 중지하고 데이터, 백업, Liestro 서버의 키까지 지웁니다
```

런타임은 `DATABASE_URL`을 채워서 평소대로 띄웁니다.

```bash
DATABASE_URL=postgres://dm:dm@127.0.0.1:5432/digital_matter pnpm runtime
```

어느 저장소가 살아 있는지는 `GET /health`가 알려 줍니다. `"backend":"postgres"` 또는 `"backend":"memory"`로 나옵니다.

마이그레이션 파일은 없습니다. 런타임이 접속할 때 `events`와 `snapshots` 테이블을 직접 만듭니다(`packages/persistence/src/pg.ts`의 `ensureSchema`, `CREATE TABLE IF NOT EXISTS`). 빈 데이터베이스에 처음 붙을 때도 따로 할 일이 없습니다.

윈도우에서는 `localhost` 대신 `127.0.0.1`을 씁니다. `localhost`는 IPv6 `::1`로 풀릴 수 있고 거기에는 컨테이너가 떠 있지 않습니다. 5432 포트가 이미 쓰이고 있으면 `DM_PG_PORT`에 비어 있는 포트를 지정하고 `DATABASE_URL`에도 같은 포트를 적습니다.

컨테이너는 브로커와 같이 루프백에만 붙습니다. 이 데이터베이스에는 당신이 한 일의 형태 기록이 들어 있고, 모든 인터페이스에 열면 그 기록과 `dm` 이라는 비밀번호를 같은 망의 모든 기계에 내주게 됩니다.

비밀번호는 `DM_PG_PASSWORD` 로 바꿉니다. 기본값은 `dm` 이라서 위의 `DATABASE_URL` 은 그대로 동작합니다.

Postgres 는 볼륨을 처음 만들 때만 이 값을 읽습니다. 이미 만들어진 데이터베이스의 비밀번호를 바꾸려면 `docker compose down -v`(데이터, 백업, Liestro 서버의 키를 지웁니다)나 `ALTER ROLE` 이 필요합니다. 그렇지 않으면 데이터베이스는 예전 비밀번호를 계속 요구하고, 런타임 접속은 이유가 보이지 않는 채로 거절됩니다.

## 라이선스

[MIT](LICENSE) 입니다. 캡처 기반 두 가지는 라이선스가 갈리도록 일부러 패키지를 나눴습니다.

`packages/screen-capture` 가 기본 경로이고 MIT 이며 윈도우 그리기 API 를 씁니다. `packages/screen-capture-obs` 는 OBS Studio 를 쓰는데 OBS 는 GPL v2 이상이라, 그 패키지가 자기 GPL 라이선스를 따로 들고 있고 기본 빌드는 그 패키지를 import 하지 않습니다. 쓰기로 정하면 GPL 이 함께 따라옵니다.

## 아키텍처

전체 구조는 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), 런타임 루프는 [`docs/RUNTIME_LOOP.md`](docs/RUNTIME_LOOP.md), 설계 결정은 [`docs/adr/`](docs/adr/), 진행 상황은 [`docs/STATUS.md`](docs/STATUS.md)를 보세요.

내부 패키지는 `@particle/*` 네임스페이스이며, pnpm + Turborepo 모노레포로 구성됩니다.

## 상태

Phase 0–8(런타임, UI 매터, 능력, 메모리, 영속화, 신뢰성) 완료에 더해 **Concept v2(행동 레이어)** 를 엔드투엔드로 구현했습니다. 의도 엔진(P1), 브라우저 확장과 통신 형태 인시던트(P2), 데스크톱 에이전트(P3), 되돌리기 학습(P4), 정직한 감지 표시입니다.

그 위에 내용을 읽는 두 계층이 올라갔습니다. 확장은 보고 있는 페이지의 이름들을 읽고, 모델은 찍은 창을 읽습니다.

유닛과 통합 테스트, Playwright E2E(실제 확장 프로그램을 라이브 런타임에 붙이는 테스트, 한국어 옵션 페이지 포함), CI 모두 그린입니다. 테스트 개수와 진행 상황은 [`docs/STATUS.md`](docs/STATUS.md), 행동 레이어 설명은 [`docs/CONCEPT_V2.md`](docs/CONCEPT_V2.md) 에 있습니다.
