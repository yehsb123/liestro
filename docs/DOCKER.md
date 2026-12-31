# Docker로 설치하고 배포하기

집에 둔 장비, 사내 서버, 클라우드 VM에서 같은 `docker-compose.yml` 을 씁니다. 확인한 환경과 아직 확인하지 않은
항목은 [설치 확인](#설치-확인)에 있습니다.

## 실행

리눅스에 Docker Engine과 Compose v2가 있으면 됩니다. Node.js와 pnpm은 필요 없습니다.

```bash
git clone https://github.com/yehsb123/liestro.git && cd liestro && docker compose up -d
```

`.env` 와 API 키가 없어도 모의 제공자로 뜹니다. 처음에는 이미지를 빌드합니다. 화면은 http://localhost:3000 입니다.

| 명령 | 뜨는 것 |
|---|---|
| `docker compose up -d` | Postgres, 런타임, 웹, 매일 도는 DB 백업 |
| `docker compose --profile server up -d` | 위 구성과 Liestro 서버 |
| `docker compose --profile tls up -d` | 위 구성과 Caddy (도메인 두 개, 80번과 443번 포트) |
| `docker compose up -d postgres` | 개발용으로 Postgres만 |

`.env` 에 `COMPOSE_PROFILES=server` 를 적으면 `docker compose up -d` 만으로 Liestro 서버까지 뜹니다. 바꿀 만한
설정은 [`.env.example`](../.env.example) 의 1부에 있습니다.

웹은 런타임을, 런타임은 Postgres를 헬스체크가 통과할 때까지 기다립니다. 서비스가 죽거나 장비가 다시 켜지면 저절로
다시 시작합니다. 로그는 서비스마다 30MB까지만 남깁니다.

```bash
docker compose ps                        # healthy 인지 확인
docker compose logs -f runtime
docker compose --profile server down     # 내리기. 데이터는 볼륨에 남습니다
```

`down -v` 는 데이터, 백업, Liestro 서버의 키를 모두 지웁니다.

## 온프레미스와 클라우드

구성은 같고 접속하는 방법만 다릅니다. Caddy를 뺀 모든 포트는 그 장비의 루프백에만 열립니다.

| 환경 | 접속 |
|---|---|
| 그 장비에서 직접 | http://localhost:3000 |
| 클라우드 VM이나 다른 방의 서버 | `ssh -L 3000:localhost:3000 -L 8787:localhost:8787 <서버>` 를 켜 두고 http://localhost:3000 |
| 폰이나 다른 컴퓨터에서 Liestro 서버 | [Tailscale](TAILSCALE.md), `tls` 프로파일, 또는 다른 사설망 프록시와 `LIESTRO_PUBLIC_URL`, `LIESTRO_SPACE_URL` |

Particle AI의 웹과 런타임에는 로그인이 없으므로 인터넷에 직접 열지 않습니다.

장비에서 돌리는 모델(Ollama 등)을 쓰려면 `DM_LOCAL_MODEL_BASE_URL=http://host.docker.internal:11434/v1` 처럼
적습니다. 이때 모델 서버가 루프백이 아니라 Docker 쪽 주소에서도 요청을 받아야 합니다.

서버 규격은 [README](../README.md#서버-규격)에 있습니다. 이미지를 직접 빌드하면 실행할 때보다 메모리와 디스크를 더
쓰므로, 작은 장비에서는 레지스트리에 올린 이미지를 받아 쓰는 편이 낫습니다.

## Liestro 서버

```bash
LIESTRO_PAIR_OWNER=<이름> docker compose --profile server up -d
docker compose --profile server logs server     # 10분 안에 여기 나온 주소를 엽니다
docker compose --profile server up -d           # 연결한 뒤 이름 없이 다시 띄웁니다
```

기기를 연결하면 10분 안에 화면의 잠금 등록 버튼을 누릅니다. 그 뒤로는 위험한 작업을 승인하거나 다른 기기를 추가할 때
그 기기의 잠금(PIN, 지문, 얼굴)을 풀어야 합니다. 등록하지 않은 기기는 승인할 수 없으므로 위 순서로 다시 추가합니다.

잠금 확인은 `http://localhost` 나 호스트 이름이 있는 https 주소에서만 동작합니다. `http://127.0.0.1` 처럼 IP 주소로
열면 승인과 기기 추가가 거절됩니다.

키 9개와 설치 번호는 처음 시작할 때 자동으로 만들어 `liestro_keys` 볼륨에 둡니다. 웹 푸시 키는
`LIESTRO_PUSH_CONTACT` 를 적으면 만듭니다. **키를 잃으면 저장한 자격증명과 개인 백업을 열 수 없습니다.** 처음 띄운 뒤
이 장비 밖에 복사해 둡니다. 저장소 폴더 안에는 두지 않습니다. 이미지를 빌드하거나 커밋할 때 키가 섞일 수 있습니다.

```bash
mkdir -p -m 700 ~/liestro-keep
docker compose --profile server cp server:/etc/liestro/server.env ~/liestro-keep/server.env
```

### 특권 컨테이너로 띄웁니다

서버는 작업마다 bubblewrap으로 격리한 Worker를 띄웁니다. 여기에는 일반 컨테이너에 없는 권한이 필요해서 이 서비스만
`privileged` 입니다. 서버가 뚫리면 장비 전체가 위험해진다는 점은 root로 도는 systemd 설치와 같습니다. 그래서 기본
구성에 넣지 않았습니다.

cgroup v2가 필요합니다. 우분투 23.10 이상에서는 AppArmor가 막아 다음 오류로 시작하지 않을 수 있습니다.

```
bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
```

이때는 [`INSTALL_SERVER.md`](INSTALL_SERVER.md)의 systemd 설치를 권합니다. 장비 전체의 제한을 푸는
`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0` 도 있지만 다른 프로그램에도 적용됩니다.

### 도메인으로 열기

두 도메인이 이 장비를 가리키게 하고 80번과 443번을 연 다음 `.env` 에 적습니다. 서버의 공개 주소는 여기서 저절로
정해지고, 인증서는 Caddy가 받아 옵니다. 도메인이 두 개인 이유는 [`CDN_AND_PROXY.md`](CDN_AND_PROXY.md)에 있습니다.

```bash
COMPOSE_PROFILES=tls
LIESTRO_PUBLIC_HOST=liestro.example
LIESTRO_SPACE_HOST=spaces.example
```

### 데스크톱 화면 보기

서버 이미지에 필요한 프로그램(`xvfb`, `openbox`, `ffmpeg`, `xdotool`)이 들어 있습니다. 화면은 WebRTC로 가는데
컨테이너의 주소는 다른 장비에서 닿지 않으므로, 폰에서 보려면 TURN 중계 서버가 있어야 합니다. `tls` 프로파일의
Caddy는 이 연결을 중계하지 않습니다. 중계 서버를 [`INSTALL_SERVER.md`](INSTALL_SERVER.md#turn-중계-서버)대로 띄우고
`.env` 에 적습니다.

```bash
LIESTRO_TURN_URL=turns:turn.example.com:5349
LIESTRO_TURN_SECRET=<coturn의 static-auth-secret>
```

## 볼륨과 백업

| 볼륨 | 내용 |
|---|---|
| `dm_pgdata` | 데이터베이스 |
| `liestro_backups` | DB 백업과 개인 백업. `LIESTRO_BACKUP_DIR` 로 다른 디스크의 폴더를 쓸 수 있습니다 |
| `liestro_state` | Liestro 서버의 작업 폴더, 결과, 암호화한 자격증명 |
| `liestro_keys` | Liestro 서버의 키 |
| `caddy_data`, `caddy_config` | 인증서 |

기본값은 백업이 원본과 같은 디스크에 있습니다. 디스크 고장에 대비하려면 `LIESTRO_BACKUP_DIR` 을 다른 디스크로 정합니다.

### Particle AI의 데이터: 자동

`backup` 서비스가 하루에 한 번 저장하고 최근 7개를 남깁니다. 26시간 안에 만든 백업이 없으면 `unhealthy` 가 됩니다.
이 파일은 암호화되지 않습니다.

```bash
docker compose exec backup ls -l /backups
docker compose stop runtime
docker compose exec backup pg_restore --clean --if-exists -d digital_matter /backups/<파일 이름>
docker compose start runtime
```

### Liestro 서버의 데이터: 직접 실행

자동 백업에는 **들어가지 않습니다.** 데이터 보안 설계가 암호화와 삭제 기록 확인을 요구하기 때문입니다. 서버를 멈추고
사람마다 실행합니다.

```bash
docker compose --profile server stop server
docker compose --profile server run --rm server backup create <이름> /backups/<이름>-1.bak
mkdir -p -m 700 ~/liestro-keep
docker compose --profile server cp server:/var/lib/liestro/control/deletions ~/liestro-keep/deletions
docker compose --profile server start server
```

삭제 기록(`deletions`)은 백업과 다른 곳에 둡니다. 삭제한 것이 없으면 이 폴더가 아직 없을 수 있습니다. 새 장비로 옮길
때는 보관한 키와 삭제 기록을 새 장비의 `~/liestro-keep` 에 옮깁니다. 서버를 처음 띄우기 전에 키를 볼륨에 넣고, 같은
방법으로 삭제 기록도 넣은 뒤 `restore` 를 실행합니다.

```bash
docker compose --profile server run --rm -v "$HOME/liestro-keep/server.env:/tmp/server.env:ro" --entrypoint sh server \
  -c 'install -m 600 /tmp/server.env /etc/liestro/server.env'
docker compose --profile server run --rm -v "$HOME/liestro-keep/deletions:/tmp/deletions:ro" --entrypoint sh server \
  -c 'mkdir -p /var/lib/liestro/control && cp -r /tmp/deletions /var/lib/liestro/control/'
docker compose --profile server run --rm server backup restore <이름> /backups/<이름>-1.bak
```

백업에 들어가는 항목과 복원 규칙은 [`INSTALL_SERVER.md`](INSTALL_SERVER.md#백업)와 같습니다.

### 데이터베이스 비밀번호

기본값은 `dm` 이고 자동으로 만들지 않습니다. 이미 있는 볼륨과 `pnpm runtime` 이 이 값을 쓰기 때문입니다. 여러 사람이
로그인하는 장비라면 **처음 띄우기 전에** `.env` 에 적습니다. 값은 `openssl rand -hex 24` 로 만듭니다. 접속 주소에
그대로 들어가므로 영문자와 숫자만 씁니다.

## 이미지 태그와 레지스트리

이미지 이름은 `<LIESTRO_IMAGE_PREFIX>-<서비스>:<LIESTRO_VERSION>` 입니다. 비워 두면 `liestro-runtime:dev` 처럼 됩니다.

| 태그 | 쓰는 때 |
|---|---|
| `dev` | 내 장비에서 빌드한 것. 올리지 않습니다 |
| `0.1.0` | 배포. 한 번 올린 버전은 덮어쓰지 않습니다 |
| `sha-<커밋 앞 12자리>` | 배포 전 시험 |

`latest` 는 만들지 않습니다. 어느 버전이 도는지 알 수 없고 되돌릴 때도 기준이 없습니다.

### 올리기

커밋하지 않은 변경이 없는 상태에서 빌드합니다. `.dockerignore` 가 `.env` 와 키 파일을 빼지만, 처음 올리기 전에
이미지 내용을 한 번 확인합니다. GitHub의 레지스트리를 쓸 때의 예입니다.

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <계정> --password-stdin   # write:packages 권한
export LIESTRO_IMAGE_PREFIX=ghcr.io/<계정>/liestro LIESTRO_VERSION=0.1.0
docker compose --profile server build --pull
docker run --rm --entrypoint find $LIESTRO_IMAGE_PREFIX-runtime:$LIESTRO_VERSION /app \( -name '.env*' -o -name server.env \) -not -path '*/node_modules/*'
docker compose --profile server push runtime web server
```

`find` 는 아무것도 출력하지 않아야 합니다. SBOM과 GPL 패키지 확인은 [`DEPENDENCIES.md`](DEPENDENCIES.md#sbom-만들기)를
따릅니다. `NEXT_PUBLIC_RUNTIME_URL` 은 빌드할 때 웹 이미지에 박히므로, 여러 곳에서 쓸 이미지는 비워 두고 빌드합니다.

위 명령은 빌드한 장비의 CPU용 이미지만 만듭니다. ARM 서버까지 지원하려면 서비스마다 다음을 실행합니다. 이 명령은
빌드와 푸시를 함께 합니다.

```bash
docker buildx create --use --name liestro
docker buildx build --platform linux/amd64,linux/arm64 --target runtime \
  -t $LIESTRO_IMAGE_PREFIX-runtime:$LIESTRO_VERSION --push .     # web, server 도 같은 방법으로
```

### 받아서 쓰기

`.env` 에 이름과 버전을 적습니다. compose 파일이 `deploy/` 의 파일을 쓰므로 저장소는 그대로 받아야 합니다.

```bash
LIESTRO_IMAGE_PREFIX=ghcr.io/<계정>/liestro
LIESTRO_VERSION=0.1.0
```

```bash
docker compose pull && docker compose up -d --no-build
```

새 버전으로 바꿀 때는 `LIESTRO_VERSION` 만 고치고 같은 명령을 실행합니다. 되돌릴 때는 이전 버전을 적습니다. 데이터
형식이 바뀐 버전은 그대로 되돌릴 수 없을 수 있으니 바꾸기 전에 백업합니다.

## 설치 확인

2026년 12월 25일 윈도우 11의 Docker Desktop(WSL2)에서 아래 명령을 실행해 모두 통과했습니다. 이벤트를 넣은 뒤
런타임과 서버를 다시 시작하는 시험도 했고, 두 서비스 모두 14초 안에 `healthy` 가 됐습니다.

우분투 서버, ARM 장비, `tls` 프로파일의 인증서 발급, 백업 복원은 아직 확인하지 않았습니다. 새 장비에 설치하면 아래
순서로 확인합니다.

```bash
docker compose config -q
docker compose --profile server build
docker compose up -d --wait && docker compose ps
curl -s http://127.0.0.1:8787/health                 # "backend":"postgres"
docker compose exec backup ls -l /backups            # db-….dump 가 하나 있어야 합니다
docker compose --profile server up -d --wait         # 격리가 안 되는 장비에서는 여기서 실패합니다
docker compose --profile server restart server       # 다시 시작해도 떠야 합니다
```
