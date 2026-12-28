# CDN과 TLS 프록시

Liestro 서버는 TLS 없이 루프백에서만 요청을 받습니다. 밖에서 접속하려면 앞에 TLS 프록시나 사설망을 둡니다.
CDN은 선택 사항입니다. 이 문서의 구성은 아직 실제 도메인이나 CDN으로 시험하지 않았습니다.

## 서버가 정하는 캐시 규칙

캐시 여부는 서버가 응답 헤더로 정합니다. 프록시와 CDN은 이 헤더를 바꾸지 않고 따라야 합니다.

| 주소 | `Cache-Control` | 이유 |
|---|---|---|
| `/assets/<이름>.<해시>.<확장자>` | `public, max-age=31536000, immutable` | 내용이 바뀌면 주소도 바뀝니다 |
| `/sw.js`, `/manifest.webmanifest` | `no-cache` | 주소가 고정이라 쓸 때마다 `ETag` 로 확인합니다 |
| 없는 `/assets/` 주소 (404) | `no-store` | 새 버전을 올리면 그 주소에 파일이 생길 수 있습니다 |
| 채팅과 알림 스트림 | `no-store, no-transform` | 모으거나 압축하면 스트리밍이 끊깁니다 |
| 첫 화면, API, Space | `no-store` | 자격증명이나 개인 내용이 들어 있습니다 |

정적 파일의 `ETag` 는 내용의 SHA-256입니다. `If-None-Match` 가 맞으면 304로 답합니다. 코드는
`packages/server-core/src/static-files.ts` 에 있습니다.

지금 해시 주소를 쓰는 파일은 폰 화면의 스타일과 아이콘입니다. 화면의 스크립트는 첫 화면 안에 그대로 둡니다.
자격증명을 읽을 수 있는 코드를 CDN에 맡기지 않기 위해서입니다.

`apps/web` 은 별개입니다. Next.js가 `/_next/static/` 파일에 해시 주소와 1년 캐시 헤더를 직접 붙이므로 CDN은
그 경로만 캐시하면 됩니다.

## TLS 프록시: Caddy

설정 파일은 [`deploy/Caddyfile`](../deploy/Caddyfile) 입니다. 도메인 두 개가 서버를 가리켜야 하고 80번과
443번 포트가 열려 있어야 합니다. 인증서는 Caddy가 받아 옵니다. Docker로 띄울 때는 아래 명령 대신
[`DOCKER.md`](DOCKER.md#도메인으로-열기)의 `tls` 프로파일을 씁니다.

```bash
LIESTRO_PUBLIC_HOST=liestro.example LIESTRO_SPACE_HOST=spaces.example \
  caddy run --config deploy/Caddyfile
```

Liestro 서버에는 같은 주소를 넣습니다.

```bash
LIESTRO_PUBLIC_URL=https://liestro.example
LIESTRO_SPACE_URL=https://spaces.example
```

다른 프록시를 쓸 때 지켜야 할 조건은 다음과 같습니다.

1. 폰 화면과 Space를 서로 다른 도메인에 둡니다. 한 도메인의 하위 경로로 나누면 안 됩니다. 이름이 하나뿐인
   [Tailscale](TAILSCALE.md)에서는 포트로 나눕니다.
2. `text/event-stream` 응답을 모으거나 압축하지 않고, 최소 1분 동안 끊지 않습니다. 서버는 15초마다 신호를
   보냅니다.
3. 폰이 연결을 끊으면 서버로 가는 연결도 끊습니다. 서버는 이것을 보고 모델 호출을 멈춥니다.
4. `Authorization` 헤더와 Space 주소를 로그에 남기지 않습니다. Space 주소를 아는 사람은 그 Space를 볼 수
   있습니다.
5. 프록시와 서버를 같은 기계에 두고 서버 포트는 루프백에만 엽니다.

서버는 `X-Forwarded-*` 헤더를 읽지 않습니다. 시작할 때 주소 설정을 검사해서, Space나 정적 파일의 도메인이
잘못 겹치면 시작하지 않습니다. 암호화되지 않은 공개 주소처럼 사설망에서는 괜찮을 수 있는 설정은 경고만
합니다(`front.ts`).

## CDN

CDN은 TLS를 풀어 내용을 볼 수 있습니다. 전체 도메인을 CDN 뒤에 두면 CDN이 자격증명과 대화까지 보게 됩니다.
그래서 정적 파일만 CDN 도메인에서 받는 구성을 권합니다.

1. CDN에 `cdn.example` 같은 도메인을 따로 만들고 원본을 `https://liestro.example` 로 지정합니다.
2. `/assets/*` 의 GET과 HEAD만 원본으로 보냅니다. 나머지 경로는 CDN에서 404로 답합니다.
3. 캐시 시간은 "원본 헤더를 따름"으로 둡니다. 404 캐시 시간을 따로 지정하는 기능은 끕니다.
4. `Authorization` 과 `Cookie` 헤더를 원본에 넘기지 않습니다.
5. 파일 내용을 고치는 기능(코드 축소, 스크립트 삽입)을 끕니다. 내용이 바뀌면 `integrity` 검사에 걸려
   스타일이 적용되지 않습니다.
6. 서버에 `LIESTRO_ASSET_URL=https://cdn.example` 을 넣고 다시 시작합니다.

파일을 새로 올려도 캐시를 비울 필요가 없습니다. 내용이 바뀐 파일은 주소가 달라집니다. CDN에 문제가 생기면
`LIESTRO_ASSET_URL` 을 비우고 다시 시작하면 서버가 직접 보냅니다.

서버를 새 버전으로 바꾸는 순간에 열려 있던 화면은 옛 주소의 파일을 요청할 수 있습니다. CDN에 없으면 404가
되며, 화면을 새로 고치면 해결됩니다.

## 확인

```bash
curl -sI https://liestro.example/ | grep -i cache-control        # no-store
curl -s https://liestro.example/ | grep -o '/assets/[^"]*'       # 해시 주소
curl -sI https://cdn.example/assets/phone.<해시>.css             # immutable, 두 번째부터 CDN 캐시 적중
curl -s -o /dev/null -w '%{http_code}\n' https://cdn.example/    # 404
```
