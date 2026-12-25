# Liestro 서버 설치, 백업, 복원

Docker로 띄우려면 [`DOCKER.md`](DOCKER.md)를 봅니다.

리눅스 장비 한 대에 systemd로 띄우는 방법입니다. 2026년 12월 25일에 썼고, 이 순서대로 실제로 설치해 본 적은
아직 없습니다.

## 준비물

- Node 20.12 이상(`/usr/bin/node`), pnpm, Postgres
- `bubblewrap`, `curl`, `ca-certificates`
- cgroup v2를 쓰는 리눅스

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

상태 폴더의 경로가 39바이트보다 길면 Gmail과 GitHub 호출이 거절됩니다.

`server.env` 에 `DATABASE_URL` 과 `LIESTRO_PAIR_OWNER` 를 적고 시작합니다.

```bash
sudo install -m 644 deploy/liestro.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now liestro
sudo journalctl -u liestro -n 20
```

## 처음 연결

1. 로그에 나온 주소를 10분 안에 추가할 기기에서 엽니다. 폰에서 열려면 먼저 [`CDN_AND_PROXY.md`](CDN_AND_PROXY.md)
   대로 주소를 정해야 합니다.
2. 연결이 되면 2분 안에 화면의 잠금 등록 버튼을 누르고, `LIESTRO_PAIR_OWNER` 를 비운 뒤 다시 시작합니다.
   승인과 다른 기기 추가에는 등록한 잠금이 필요합니다. 잠금 확인은 https 주소나 `http://localhost` 에서만
   동작합니다.
3. GitHub를 쓰려면 화면에서 용도를 "Gmail, GitHub 연결"로 골라 토큰을 저장합니다. 출처는 GitHub이
   `https://api.github.com`, Gmail이 `https://gmail.googleapis.com` 입니다. Gmail은 로그인 절차가 없어서 직접
   발급한 액세스 토큰만 쓸 수 있고, 이 토큰은 보통 1시간이면 만료됩니다.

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
