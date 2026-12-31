# Liestro 의존성과 실행 프로파일

버전은 2026년 12월 24일에 `package.json` 과 `pnpm-lock.yaml` 에서 확인했습니다. Node.js와 werift는 12월 30일에
고쳤습니다.

## 지금 쓰는 의존성

| 이름 | 선언한 범위 | 잠긴 버전 | 쓰는 곳 |
|---|---|---|---|
| Node.js | `>=22` (werift가 요구) | 잠그지 않음 (CI는 22) | 전체 |
| pnpm | `10.33.3` | `packageManager` 로 고정 | 설치 |
| TypeScript | `^5.7.2` | 5.9.3 | 전체 |
| Zod | `^3.24.1` | 3.25.76 | 계약과 검증 |
| Fastify | `^5.2.0` | 5.12.1 | `apps/runtime` |
| Next.js | `^15.1.6` | 15.5.23 | `apps/web` |
| React | `^19.0.0` | 19.2.8 | `apps/web` |
| drizzle-orm | `^0.38.3` | 0.38.4 | `packages/persistence` |
| postgres | `^3.4.5` | 3.4.9 | `packages/persistence` |
| werift | `0.29.4` | 0.29.4 | `packages/persistence` 의 `webrtc-library.ts` |
| Vitest | `^2.1.8` | 2.1.9 | 테스트 |
| Playwright | `^1.49.1` | 1.62.1 | `apps/web` 의 E2E 테스트 |

`packages/server-core` 의 암호화와 해시는 Node.js에 들어 있는 `node:crypto` 를 씁니다.

## 실행 프로파일

프로파일은 함께 설치하고 켜는 구성의 단위입니다. 아래 표는 설계입니다. `docker-compose.yml` 은 기본으로 Postgres,
런타임, 웹, DB 백업을 띄우고, `server`(Liestro 서버), `tls`(서버와 Caddy), `kafka`, `kafka-sasl` 을 프로파일로
둡니다. 사용법은 [`DOCKER.md`](DOCKER.md)에 있습니다.

Docker 없이 `code` 작업을 격리해 실행하려면 리눅스에 bubblewrap, bash, cgroup v2가 있어야 합니다. 서버를
root가 아닌 사용자로 띄우면 사용자용 systemd도 필요합니다.

| 프로파일 | 구성 | 네트워크 | 상태 |
|---|---|---|---|
| `core` | Node.js, 런타임, 웹, 모의 제공자 | 루프백 | 동작합니다 |
| `postgres` | `core` 와 PostgreSQL 16 | 루프백 | 동작합니다. compose 기본 서비스입니다 |
| `kafka` | `core` 와 Kafka 3.9.0, 직접 추가하는 `kafkajs` | 루프백 | 동작합니다 |
| `browser` | Chromium, Playwright, 출구 프록시 | 프록시만 | 계획 |
| `desktop` | Xvfb, Openbox, AT-SPI, 출구 프록시 | 프록시만 | 계획 |
| `code` | 코딩 에이전트 | 없음 | 계획 |
| `space` | 작은 웹앱 실행기 | 없음 | 계획 |

`browser`, `desktop`, `code`, `space`, `memory` 컨테이너는 `packages/server-core/src/worker-isolation.ts` 의
명세를 통과해야 합니다. 기억을 저장하고 찾는 `memory` 는 네트워크가 없고, 이미지나 호스트의 `/usr` 에
Node.js가 있어야 합니다. 메모리와 CPU 상한도 그 파일에 있으며 측정하지 않은 계획값입니다.

코딩 에이전트가 모델을 부르려면 네트워크가 필요합니다. 모델 호출은 제어 영역이 맡고 `code` 컨테이너에는
파일만 넘기는 구조로 잡았습니다. 어떤 에이전트를 쓸지는 정하지 않았습니다.

### 계획 중인 구성 요소의 조건

- 데스크톱 Worker(`bwrap-desktop.ts`)는 호스트의 `/usr` 에 Node.js, Xvfb, Openbox, ffmpeg(libvpx 포함), xdotool이
  있어야 합니다. 서버 이미지에는 데비안 패키지로 들어 있습니다. 출구 프록시는 연결하지 않아 네트워크가 없습니다.
- 데비안의 ffmpeg은 GPL로 빌드한 것입니다. 서버 이미지를 배포할 때는 이 라이선스의 고지와 소스 제공 의무를 확인합니다.
- WebRTC 라이브러리는 `werift` 입니다. MIT 라이선스이고 설치 스크립트가 없습니다. 고른 이유와 확인한 내용은
  [ADR 0019](adr/0019-desktop-workers-and-the-webrtc-library.md)에 있습니다.
- Chromium은 Playwright가 지정한 버전을 함께 씁니다. 둘 중 하나만 올리지 않습니다.
- Xvfb, Openbox, AT-SPI는 배포판 패키지로 이미지에 넣습니다. 이미지를 다이제스트로 고정해 버전을 묶습니다.
- 출구 프록시 프로그램은 정하지 않았습니다. 접속할 주소를 DNS로 확인한 뒤 사설 주소를 막을 수 있어야
  합니다.
- 이미지에 넣는 프로그램의 라이선스를 확인하고 고지 파일을 함께 넣습니다.

## 의존성 잠금

- `pnpm-lock.yaml` 을 커밋합니다. CI와 배포는 `pnpm install --frozen-lockfile` 로 설치합니다.
- `package.json` 을 고치면 잠금 파일을 같은 커밋에 넣습니다.
- 설치 스크립트는 `pnpm.onlyBuiltDependencies` 에 적은 패키지만 실행합니다. 지금은 `esbuild` 하나입니다.
- 작업 영역 컨테이너 이미지는 태그 대신 `@sha256:` 다이제스트로 적습니다. 지금 `docker-compose.yml` 과 CI의
  Postgres와 Kafka 이미지는 태그로 적혀 있어 배포 구성을 만들 때 바꿉니다.
- CI가 쓰는 GitHub Actions도 태그로 적혀 있습니다. 배포 작업을 추가할 때 커밋 해시로 바꿉니다.
- CI는 Kafka 실물 테스트를 위해 `kafkajs@2.2.4` 를 잠금 파일 밖에서 설치합니다. 배포물에는 들어가지 않습니다.

## SBOM 만들기

배포할 때마다 저장소와 컨테이너 이미지의 SBOM을 따로 만듭니다. 형식은 CycloneDX JSON을 씁니다.

저장소에 넣은 도구는 없고, 아래 명령은 아직 실행하지 않았습니다. 처음 쓸 때 잠금 파일 형식 9.0을 읽는지 확인합니다.

```bash
pnpm install --frozen-lockfile
syft dir:. -o cyclonedx-json=sbom-source.cdx.json
syft <이미지>@sha256:<다이제스트> -o cyclonedx-json=sbom-image.cdx.json
pnpm licenses list
```

1. 깨끗하게 받은 저장소에서 만들고, 커밋 해시와 도구 버전을 함께 남깁니다.
2. SBOM에 위 표의 패키지가 잠긴 버전으로 들어 있는지 대조합니다.
3. `packages/screen-capture-obs` 는 GPL입니다. 기본 배포물의 SBOM에 이 패키지가 있으면 배포를 멈춥니다.
4. SBOM 파일의 sha256을 적고 배포물과 함께 올립니다. 저장소에는 커밋하지 않습니다.
5. 취약점 확인은 `pnpm audit` 과 이미지 검사로 따로 합니다.
