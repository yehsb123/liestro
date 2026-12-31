# Liestro 서버 설치, 백업, 복원

Docker로 띄우려면 [`DOCKER.md`](DOCKER.md)를 봅니다.

리눅스 장비 한 대에 systemd로 띄우는 방법입니다. 2026년 12월 25일에 썼고, 이 순서대로 실제로 설치해 본 적은
아직 없습니다.

## 준비물

- Node 22 이상(`/usr/bin/node`), pnpm, Postgres
- `bubblewrap`, `curl`, `ca-certificates`
- cgroup v2를 쓰는 리눅스
- 데스크톱을 쓰거나 격리 테스트를 전부 통과시키려면 `xvfb`, `openbox`, `ffmpeg`(libvpx 포함), `xdotool`

Node는 `/usr` 아래에 있어야 합니다. Worker에게는 호스트의 `/usr` 만 보입니다. Gmail과 GitHub 호출은 데비안과
우분투의 인증서 위치(`/etc/ssl/certs/ca-certificates.crt`)를 씁니다.

## bubblewrap 허용

우분투 23.10부터는 AppArmor가 일반 프로그램의 사용자 네임스페이스를 제한합니다. 이때 서버는 다음 오류로 시작하지
않습니다.

```
bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
```

bubblewrap에만 허용하는 프로파일을 설치합니다. Liestro뿐 아니라 이 장비에서 `/usr/bin/bwrap` 을 부르는 모든
프로그램에 적용됩니다.

```bash
sudo install -m 644 deploy/apparmor-bwrap /etc/apparmor.d/bwrap
sudo apparmor_parser -r /etc/apparmor.d/bwrap
pnpm test:integration:bwrap   # 전부 통과해야 이 장비에서 격리가 확인된 것입니다
```

서버를 컨테이너 안에서 띄우는 경우에도 같은 오류가 날 수 있고, 그때는 이 프로파일로 풀리지 않습니다.

## 설치

```bash
# /opt/liestro 에 저장소를 둔 상태에서
cd /opt/liestro && pnpm install --frozen-lockfile
sudo install -d -m 700 /etc/liestro
sudo install -d -m 711 /var/lib/liestro
sudo node scripts/liestro-init.mjs /etc/liestro/server.env /var/lib/liestro
```

상태 폴더의 경로가 39바이트보다 길면 Gmail과 GitHub 호출, 서버 브라우저가 거절됩니다.

`server.env` 에 `DATABASE_URL` 과 `LIESTRO_PAIR_OWNER` 를 적고 시작합니다.

```bash
sudo install -m 644 deploy/liestro.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now liestro
sudo journalctl -u liestro -n 20
```

## 처음 연결

1. 로그에 나온 주소를 10분 안에 추가할 기기에서 엽니다. 폰이나 다른 컴퓨터에서 열려면 먼저
   [`TAILSCALE.md`](TAILSCALE.md)나 [`CDN_AND_PROXY.md`](CDN_AND_PROXY.md)대로 주소를 정해야 합니다.
2. 화면 위쪽의 "화면 잠금 등록"을 누릅니다. 기기를 추가한 뒤 10분 안에만 됩니다. 승인, 기기 추가, 전체
   내보내기와 삭제는 이 잠금으로 본인 확인을 합니다. 10분이 지났거나 이 기능이 생기기 전에 추가한 기기는 끊고
   다시 추가합니다.
3. `LIESTRO_PAIR_OWNER` 를 비우고 다시 시작합니다. 다음 기기부터는 "기기 추가"로 넣습니다.
4. GitHub를 쓰려면 화면에서 용도를 "Gmail, GitHub 연결"로 골라 토큰을 저장합니다. 출처는
   `https://api.github.com` 입니다.

화면 잠금은 주소가 이름이 있는 `https` 이거나 `localhost` 일 때만 됩니다. `http://127.0.0.1:8790` 이나
`https://10.0.0.5` 같은 IP 주소에서는 브라우저가 지원하지 않아 승인이 모두 거절됩니다. `LIESTRO_PUBLIC_URL` 을
나중에 다른 이름으로 바꾸면 등록한 잠금을 쓸 수 없으므로 기기를 다시 추가해야 합니다.

## 서버 브라우저

`server.env` 의 `LIESTRO_CHROMIUM` 에 Chromium의 위치를 적으면 켜집니다. bubblewrap으로 Worker를 띄우는 서버에서만
됩니다.

```bash
sudo apt-get install chromium   # 데비안
# server.env
LIESTRO_CHROMIUM=/usr/lib/chromium/chromium
```

- 데비안의 `/usr/bin/chromium` 은 실행 스크립트라 Worker 안에서 시작하지 못합니다. 위처럼 프로그램의 위치를 적습니다.
- Chromium은 `/usr` 아래에 있어야 합니다. 우분투의 `chromium` 은 snap이고 Google Chrome은 `/opt` 에 설치되므로
  그대로는 쓸 수 없습니다.
- 서버는 시작할 때 Worker 안에서 Chromium을 한 번 띄워 봅니다. 실패하면 로그에 `browser tasks are refused` 와
  이유를 적고 브라우저 없이 시작합니다.
- `cannot make its own sandbox` 라고 나오면 Worker 안에서 사용자 네임스페이스를 한 번 더 만들지 못하는
  장비입니다. AppArmor가 막는 경우가 많습니다. `--no-sandbox` 로 우회하는 설정은 없습니다.
- 접속할 사이트는 화면의 "접속 허용 목록"에 세션마다 적습니다. 처음에는 비어 있어 모두 막힙니다.
- 작업이 끝나도 브라우저를 10분 동안 남겨 둡니다. 이름, 비밀번호, 누르기를 따로 승인해도 같은 페이지에서 이어집니다.
  시간은 `LIESTRO_BROWSER_KEEP_MINUTES` 로 0에서 60까지 바꿀 수 있습니다. 0이면 작업마다 닫으므로 여러 단계로 된
  로그인은 할 수 없습니다.
- 쉬는 브라우저는 두 개까지 남깁니다. 하나가 메모리를 2GB까지 쓸 수 있으니 메모리가 적은 장비에서는 시간을 줄이세요.
- 브라우저가 닫히면 입력하던 글과 "브라우저를 닫을 때까지"만 유지되는 로그인은 사라집니다. 기한이 있는 로그인
  쿠키는 세션의 프로필에 남습니다.
- 서버 두 개가 같은 `LIESTRO_STATE_DIR` 를 쓰면 안 됩니다. 한 프로필을 두 브라우저가 열어 망가질 수 있습니다.

## 데스크톱 화면 보기

준비물에 적은 `xvfb`, `openbox`, `ffmpeg`, `xdotool` 이 있으면 켜집니다. 서버는 시작할 때 데스크톱을 한 번 띄워
보고, 실패하면 로그에 `watching a desktop is refused` 와 이유를 적고 이 기능 없이 시작합니다.

화면과 입력은 웹 주소가 아니라 WebRTC로 폰과 서버 사이를 직접 오갑니다. 그래서 Caddy 같은 웹 프록시를 거치지 않고,
서버는 연결마다 정해지지 않은 UDP 포트를 씁니다. 공개 STUN 서버는 쓰지 않습니다.

| 폰의 위치 | 필요한 것 |
|---|---|
| 서버와 같은 사설망이고 UDP가 막혀 있지 않음 | 없음 |
| 인터넷이나 휴대전화 망 | TURN 중계 서버 |
| 서버를 Docker로 띄움 | TURN 중계 서버. 컨테이너의 주소는 다른 장비에서 닿지 않습니다 |

### TURN 중계 서버

공인 IP가 있는 장비에 직접 띄운 [coturn](https://github.com/coturn/coturn)을 씁니다. 아래 설정은 예시이고, 이
저장소에서 실제 coturn과 연결해 본 적은 아직 없습니다.

```bash
# /etc/turnserver.conf
realm=turn.example.com
tls-listening-port=5349
cert=/etc/turn/fullchain.pem
pkey=/etc/turn/privkey.pem
use-auth-secret
static-auth-secret=<openssl rand -hex 32 로 만든 값>
min-port=49152
max-port=65535
no-multicast-peers
# 중계 서버를 거쳐 그 장비의 내부망에 접속하지 못하게 합니다
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
```

coturn 장비의 방화벽에서 TCP 5349와 UDP 49152-65535를 엽니다. 그 장비가 NAT 뒤에 있으면 `external-ip` 도 적습니다.
Liestro 서버의 `server.env` 에는 두 값을 함께 적고 다시 시작합니다. 하나만 적으면 서버가 시작하지 않습니다.

```bash
LIESTRO_TURN_URL=turns:turn.example.com:5349
LIESTRO_TURN_SECRET=<static-auth-secret 과 같은 값>
```

- 인증서는 공인 기관에서 받은 것이어야 합니다. 서버와 폰이 모두 확인합니다.
- `turns:` 는 TLS로 연결합니다. 뒤에 `?transport=udp` 를 붙이면 서버 쪽 라이브러리가 그 주소를 무시합니다.
- 암호화하지 않는 `turn:turn.example.com:3478` 도 쓸 수 있습니다. 화면과 입력은 WebRTC가 따로 암호화하지만 중계
  서버에 접속한다는 사실과 임시 사용자 이름은 드러납니다.
- 비밀값은 폰에 보내지 않습니다. 폰은 70분 동안만 쓸 수 있는 사용자 이름과 비밀번호를 받습니다.
- 중계 서버는 화면 내용을 볼 수 없지만 양쪽의 IP 주소와 접속 시각은 알 수 있습니다.

## Gmail 로그인

Google Cloud 콘솔에서 직접 만든 OAuth 클라이언트가 필요합니다.

1. Gmail API를 켜고, 동의 화면에 `gmail.readonly` 와 `gmail.send` 권한을 넣습니다.
2. "웹 애플리케이션" 클라이언트를 만들고 리디렉션 주소에 `LIESTRO_PUBLIC_URL` 뒤에 `/` 를 붙인 값을 적습니다.
   예: `https://liestro.example/`
3. `server.env` 에 `LIESTRO_GOOGLE_CLIENT_ID` 와 `LIESTRO_GOOGLE_CLIENT_SECRET` 을 적고 다시 시작합니다.
4. 화면에서 "Gmail 로그인"을 누릅니다. 작업에서 쓰는 자격증명 이름은 `gmail` 입니다.

- 게시하지 않은 테스트 상태의 클라이언트는 Google이 7일 뒤에 로그인을 끊습니다. 이때는 다시 로그인합니다.
- 홈 화면에 추가한 앱에서는 Google을 거친 뒤 일반 브라우저로 돌아올 수 있습니다. 그 브라우저도 등록한 기기가
  아니면 로그인이 끝나지 않으니, 등록한 브라우저에서 로그인합니다.

## 전체 내보내기와 삭제

화면 맨 아래의 "내 데이터"에 있습니다. bubblewrap으로 Worker를 띄우는 서버에서만 됩니다. 내보낸 파일은 암호화되지
않습니다. 삭제하면 모든 기기가 끊기고, 다시 쓰려면 `LIESTRO_PAIR_OWNER` 로 기기를 추가합니다. 이미 만들어 둔 백업
파일은 직접 지워야 합니다.

## 백업

서버를 멈추고 실행합니다. 켜져 있으면 읽는 도중에 파일이 바뀔 수 있습니다. 남은 Worker 기록이 있으면 명령이
거절됩니다.

```bash
sudo systemctl stop liestro
sudo sh -c 'set -a; . /etc/liestro/server.env; cd /opt/liestro &&
  pnpm --filter @particle/persistence backup create <사용자 이름> /backup/liestro-1.bak'
sudo systemctl start liestro
```

- 세션과 감사 기록, 암호화된 자격증명, 작업 폴더의 파일, 메모리, 작업 결과가 들어갑니다. 파일 전체를
  `LIESTRO_KEY_BACKUP` 으로 암호화합니다.
- 브라우저 프로필, 예약 작업, 기기 목록, 연결 기록은 들어가지 않습니다.
- `/var/lib/liestro/control/deletions` 도 백업과 다른 곳에 복사합니다. 없으면 삭제 기록이 있는 백업은 복원되지
  않습니다.
- `LIESTRO_KEY_BACKUP` 과 `LIESTRO_KEY_VAULT` 를 이 장비 밖에 보관합니다. 앞의 키가 없으면 백업을 열 수 없고,
  뒤의 키가 없으면 복원한 자격증명을 쓸 수 없습니다.
- Docker로 Worker를 띄우는 서버는 아직 백업할 수 없습니다.

## 복원

새 장비라면 위 순서로 설치하고, 보관한 두 키를 `server.env` 에 적고, 삭제 기록을 같은 위치에 넣습니다. 서버를
멈춘 상태에서 `create` 대신 `restore` 로 같은 명령을 실행합니다.

- 이미 있는 항목은 덮어쓰지 않습니다. 중간에 끊겼으면 다시 실행하면 됩니다.
- 에이전트가 삭제한 파일은 되살리지 않습니다. 삭제는 백업이나 복원을 실행할 때 기록에 옮겨 적으므로, 마지막
  백업 뒤에 삭제한 파일은 서버의 데이터베이스를 잃으면 되살아날 수 있습니다.
- 복원한 세션은 멈춘 상태이고 다시 시작할 수 없습니다. 메모리는 새 세션에서 그대로 쓰입니다.
