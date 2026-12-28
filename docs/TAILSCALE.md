# Tailscale로 접속하기

내 컴퓨터와 폰에서 Tailscale 망(tailnet)을 거쳐 Liestro 서버에 접속하는 방법입니다. 도메인을 사거나 공유기와
방화벽의 포트를 열 필요가 없습니다. 2026년 12월 25일에 썼고, 실제 tailnet에서는 아직 시험하지 않았습니다.
`tailscale` 명령도 공식 문서와 대조하지 못했으므로, 다르게 동작하면 `tailscale serve --help` 를 따릅니다.

## 구조

서버는 지금처럼 루프백에서만 요청을 받고, 같은 장비의 `tailscale serve` 가 HTTPS를 풀어 넘깁니다.

| 여는 주소 | 넘기는 곳 | 내용 |
|---|---|---|
| `https://<장비 이름>` | `127.0.0.1:8790` | 폰 화면과 API |
| `https://<장비 이름>:8443` | `127.0.0.1:8791` | Space |

`http://100.x.y.z:8790` 같은 IP 주소는 쓰지 않습니다. 브라우저가 화면 잠금을 지원하지 않아 승인이 모두 거절됩니다.

## 1. 서버 장비

1. Tailscale을 설치하고 `sudo tailscale up` 으로 로그인합니다. Docker로 띄울 때도 컨테이너가 아니라 장비에 설치합니다.
2. Tailscale 관리 화면의 DNS 항목에서 MagicDNS와 HTTPS 인증서를 켭니다. 인증서를 받으면 장비 이름이 공개 인증서
   기록(Certificate Transparency)에 남습니다. 알려지면 곤란한 이름이면 먼저 바꿉니다.
3. 장비의 전체 이름을 확인합니다. `Self` 의 `DNSName` 이고 `liestro.tail1234.ts.net` 같은 모양입니다.

   ```bash
   tailscale status --json
   ```

4. 두 포트를 연결합니다. `--bg` 를 붙이면 터미널을 닫아도 유지됩니다.

   ```bash
   sudo tailscale serve --bg --https=443 http://127.0.0.1:8790
   sudo tailscale serve --bg --https=8443 http://127.0.0.1:8791
   tailscale serve status
   ```

## 2. Liestro 서버

Docker는 `.env` 에, systemd는 `/etc/liestro/server.env` 에 적습니다.

```bash
LIESTRO_TAILSCALE_HOST=liestro.tail1234.ts.net
LIESTRO_PAIR_OWNER=<이름>
```

```bash
docker compose --profile server up -d && docker compose --profile server logs server   # Docker
sudo systemctl restart liestro && sudo journalctl -u liestro -n 20                      # systemd
```

두 공개 주소는 이 이름에서 정해집니다. `LIESTRO_PUBLIC_URL`, `LIESTRO_SPACE_URL`, Caddy용 도메인 두 개와 함께
적으면 서버가 시작하지 않습니다. 443이나 8443이 아닌 포트를 쓰거나 이름이 `ts.net` 으로 끝나지 않으면 이 설정 대신
`LIESTRO_PUBLIC_URL` 과 `LIESTRO_SPACE_URL` 을 직접 적습니다.

Docker에서는 "the port without TLS can be reached from other machines" 경고가 나옵니다. compose가 포트를 장비의
루프백에만 열기 때문에 `docker-compose.yml` 의 `ports` 를 고치지 않았다면 괜찮습니다.

## 3. 내 컴퓨터와 폰

1. Tailscale을 설치하고 같은 tailnet에 로그인합니다.
2. 서버 로그에 나온 `https://…/#pair=…` 주소를 10분 안에 엽니다.
3. "화면 잠금 등록"을 누릅니다. 역시 10분 안에만 됩니다.
4. 서버 설정에서 `LIESTRO_PAIR_OWNER` 를 비우고 다시 시작합니다. 다음 기기는 화면의 "기기 추가"로 넣습니다.

이미 다른 주소로 쓰던 서버라면 등록한 화면 잠금을 새 주소에서 쓸 수 없으므로 기기를 다시 추가합니다.

## 보안

- **`tailscale funnel` 은 쓰지 않습니다.** 같은 주소를 인터넷 전체에 엽니다. `tailscale serve status` 에 Funnel이
  켜져 있다고 나오면 끕니다.
- 기본 접근 규칙이면 tailnet의 모든 기기가 주소를 열 수 있습니다. 여러 사람이 쓰는 tailnet이라면 접근 규칙에서 이
  장비의 TCP 443과 8443을 필요한 기기에만 허용합니다.
- tailnet에 있다는 것만으로 로그인되지 않습니다. 서버는 등록한 기기의 자격증명만 믿고, Tailscale이 붙이는 사용자
  헤더는 읽지 않습니다.
- 게시한 Space도 tailnet 안에서만 열립니다.
- Particle AI의 웹(3000)과 런타임(8787)은 연결하지 않습니다. 로그인이 없습니다.

## 확인과 문제 해결

내 컴퓨터에서 실행합니다.

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://liestro.tail1234.ts.net/health   # 200
curl -s -o /dev/null -w '%{http_code}\n' https://liestro.tail1234.ts.net:8443/    # 404가 정상입니다
```

| 증상 | 확인할 것 |
|---|---|
| 이름을 찾지 못함 | 내 컴퓨터의 Tailscale이 켜져 있는지, MagicDNS가 켜져 있는지 |
| 인증서 오류 | 관리 화면의 HTTPS 인증서. 처음 열 때는 발급에 시간이 걸릴 수 있습니다 |
| 502 | 서버가 떠 있는지. 서버 장비에서 `curl http://127.0.0.1:8790/health` |
| 443 포트 충돌 | `tls` 프로파일의 Caddy가 떠 있는지. Tailscale에는 `server` 프로파일만 씁니다 |
| 승인이 거절됨 | IP가 아닌 이름으로 열었는지, 화면 잠금을 등록했는지 |

## 끄기

```bash
sudo tailscale serve --https=443 off
sudo tailscale serve --https=8443 off
```

그다음 `LIESTRO_TAILSCALE_HOST` 를 비우고 서버를 다시 시작합니다.
