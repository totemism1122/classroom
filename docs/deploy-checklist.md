# 배포 점검과 백업·복구 절차

운영 서버(VPS)에 올릴 때와 학기마다 확인하는 절차. 보안 점검표는 ARCHITECTURE.md 7절, 운영 원칙은 기획서 탭 4("백업은 자동, 복구는 학기마다 한 번 연습").

## 1. 외부에 열린 것 확인 (DB 포트 비노출)
compose에서 호스트로 포트를 여는 서비스는 caddy(80, 443)뿐이다. `tests/unit/compose-ports.test.ts`가 이를 지킨다. 서버에서는 실제로도 확인한다.
- 서버에서: `docker compose ps` 의 PORTS 열에 caddy 외에는 `0.0.0.0:`이 없어야 한다. `ss -ltnp` 에 5432·3000이 없어야 한다.
- 서버 밖(교사 PC)에서: `nc -zv <서버 IP> 5432` 와 `nc -zv <서버 IP> 3000` 이 모두 실패해야 한다.
- 방화벽(ufw 등)은 22, 80, 443만 연다. 이것은 compose 설정과 별개의 두 번째 방어선이다.

## 2. 보안 헤더 확인
Caddyfile의 `(security_headers)` snippet이 두 `handle` 블록(`/api/auth/*`, 그 밖)에 걸려 있다. 헤더 정의는 `tests/unit/caddyfile.test.ts`가, 문법은 CI의 `caddy validate`가 확인한다. 서버에서는 실제 응답을 본다.
```
curl -sI https://<도메인>/ | grep -iE 'strict-transport|x-content-type|referrer-policy|content-security|permissions-policy|^server'
curl -si -X POST https://<도메인>/api/auth/student -H 'content-type: application/json' -d '{}' | grep -iE 'strict-transport|x-content-type|referrer-policy|content-security|permissions-policy|^server'
```
둘 다 HSTS(`max-age=31536000; includeSubDomains`), `nosniff`, `strict-origin-when-cross-origin`, `frame-ancestors 'none'`, Permissions-Policy가 한 번씩 보이고, `Server` 헤더는 없어야 한다.
CSP는 지금 `frame-ancestors`만 있다. 본문 정책(script-src 등)은 PDF.js·KaTeX·유튜브 임베드가 들어오는 2단계에서 정한다.
HSTS는 한 번 받으면 브라우저가 1년간 HTTPS만 쓴다. 도메인이 바뀌거나 HTTPS가 잠시 깨지는 일이 없는지 확인하고 올린다.

## 3. Caddy가 실제 접속 IP를 보는지 확인 (ADR 0012)
학생 로그인의 IP 상한(15분 200회)은 Caddy가 붙인 `X-Forwarded-For` 맨 오른쪽 값으로 센다. Docker 경로에서 모든 접속이 브리지 게이트웨이 주소(예: 172.18.0.1) 하나로 보이면 IP 상한이 사이트 전체 상한이 되어, 한 반이 오타를 내는 것만으로 전교가 15분 잠길 수 있다. 서버를 처음 올릴 때와 Docker·OS를 업그레이드한 뒤, IPv6를 켜거나 끌 때마다 확인한다.

**절차** (학교 와이파이와 LTE에서 각각)
1. 비교 기준: 서버에서 `docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "select left(key,10) as key, fail_count, window_started_at from login_attempts order by window_started_at desc"'` 를 실행해 행 수와 fail_count를 적어 둔다. 키는 HMAC이라 IP를 알아볼 수 없다. 행 하나가 키 하나다.
2. 학교 와이파이에 연결된 기기에서 쿠키가 없는 새 브라우저 창(시크릿 창)으로 틀린 코드를 한 번 입력한다.
3. LTE(와이파이 끄고 데이터망)에 연결된 휴대폰에서 같은 방식으로 한 번 입력한다.
4. 1번을 다시 실행한다. **행이 두 개 늘고 각각 fail_count가 1**이면 정상이다(쿠키 없는 첫 요청은 기기 행을 만들지 않고 IP 행만 만든다). 행이 하나만 늘고 fail_count가 2면 두 접속이 같은 주소로 보이는 것이므로 실패다.
5. 헤더 위조가 무시되는지도 본다. 같은 기기에서 `curl -s -X POST https://<도메인>/api/auth/student -H 'content-type: application/json' -H 'X-Forwarded-For: 203.0.113.7' -d '{"code":"AAAAAAAA"}'` 를 `203.0.113.8`로 바꿔 한 번 더 보낸 뒤 1번을 실행했을 때, 행이 새로 늘지 않고 기존 행의 fail_count만 올라가야 한다. 위조 값마다 행이 생기면 클라이언트가 보낸 값을 믿고 있는 것이다.
6. 결과(날짜, 확인한 망, 정상/실패)를 운영 노트에 남긴다.

**실패하면 (브리지 게이트웨이 주소로 뭉개지는 경우)**
- 원인 1, docker-proxy(userland proxy): IPv6로 들어온 연결이나 같은 호스트 안에서 들어온 연결은 docker-proxy를 거치며 원래 주소를 잃는다. IPv4 외부 연결은 보통 iptables DNAT라서 원래 주소가 유지된다.
- 원인 2, IPv6: Docker 기본 설정에서 IPv6 포트 게시는 docker-proxy가 받아 브리지 게이트웨이 주소로 다시 연결한다. 학교망이 IPv6를 주면 이 경로로 뭉개질 수 있다.
- 조치, 순서대로 시도하고 매번 위 절차로 다시 확인한다.
  1. `/etc/docker/daemon.json`에 `{"userland-proxy": false}`를 넣고 Docker를 재시작한다(`systemctl restart docker`, 모든 컨테이너가 재시작되므로 수업 없는 시간에).
  2. IPv6를 쓰려면 daemon.json에 `"ipv6": true, "ip6tables": true`와 IPv6 서브넷을 설정한다. 확인이 끝나기 전까지는 DNS에 AAAA 레코드를 넣지 않는다(IPv4만 공개).
  3. 위로 해결되지 않으면 학생 로그인을 열기 전에 중단하고 보고한다. Caddy 앞에 Cloudflare 같은 프록시를 두면 접속 IP가 프록시 주소가 되므로 `trusted_proxies`와 IP 추출(ADR 0012)을 함께 바꿔야 한다.

## 4. 백업 준비 (최초 1회)
백업은 age로 암호화한다. 서버에는 공개키만 둔다. 비밀키가 서버에 없으므로 서버가 뚫려도 백업 파일은 읽히지 않는다.
1. 교사 PC(서버가 아닌 곳)에서 키를 만든다. `age-keygen -o classroom-backup-key.txt` 출력의 `Public key: age1...` 가 공개키다.
2. **비밀키 파일은 두 곳 이상에 따로 보관한다**(비밀번호 관리자 + 오프라인 USB 등). 잃으면 모든 백업이 복구 불가이고, 저장소와 서버에는 절대 두지 않는다.
3. 서버 `.env`의 `BACKUP_AGE_RECIPIENT`에 공개키를 넣는다. 필요하면 `BACKUP_DIR`(기본 `./backups`), `BACKUP_KEEP`(기본 30)도 넣는다.
4. 서버에 age를 설치한다(`apt install age`). 서버 시각은 Asia/Seoul 기준이다.
5. 첫 실행으로 확인한다. `./scripts/backup.sh` 후 `backups/`에 `db-날짜-시각.dump.age`, `files-날짜-시각.tar.age`가 생기고, `head -c 21 backups/db-*.age`가 `age-encryption.org/v1`이면 된다.
6. 매일 새벽 실행하도록 cron에 건다(`crontab -e`). 기본 30개는 매일 1회 실행 기준 30일치이고, 종류(db, files)별로 센다.
   ```
   CRON_TZ=Asia/Seoul
   30 3 * * * cd /srv/classroom && ./scripts/backup.sh >> /var/log/classroom-backup.log 2>&1
   ```
7. **서버 밖으로 복사한다.** 서버 디스크가 망가지면 같은 서버의 백업도 같이 사라지므로 외부 저장소(교사 PC, Google Drive, B2 등)에 복사한다. 암호문이라 외부에 둬도 된다. 예: `50 3 * * * rclone copy /srv/classroom/backups remote:classroom-backups`. 이 복사는 backup.sh 밖의 별도 작업이다.
8. **`.env`도 별도로 보관한다.** 백업에는 `.env`가 들어 있지 않다. `CODE_PEPPER`·`TOTP_ENC_KEY`·`SESSION_SECRET`을 잃으면 DB를 복원해도 학생 코드 로그인과 교사 TOTP가 모두 동작하지 않는다. 비밀 관리 방식(교사 PC의 비밀번호 관리자)으로 `.env` 사본을 비밀키와 같은 수준으로 보관한다.

월별 점검: 외부 저장소에 어제 날짜 백업이 있는지 본다. 이 점검이 빠지면 실패한 cron을 모른 채 지나간다.

## 5. 복구 리허설 (학기 1회, 30분)
복구해 보지 않은 백업은 없는 것과 같다. 빈 환경(교사 PC의 Docker 또는 임시 VPS)에서 한다. 운영 서버를 건드리지 않는다.
1. 저장소를 받고 `.env`를 준비한다(운영 `.env` 사본. 4절의 8번). `docker compose build`.
2. 외부 저장소에서 가장 최근의 `db-*.dump.age`, `files-*.tar.age`와 같은 시각의 쌍을 가져온다. 비밀키 파일도 가져온다.
3. `docker compose up -d db` 로 DB만 올린다.
4. 복원한다. `--clean`은 백업에 있는 객체를 지우고 다시 만든다(빈 DB에서도 안전). 확인 프롬프트에 `restore`를 입력한다.
   ```
   ./scripts/restore.sh --clean --identity ~/classroom-backup-key.txt \
     --files backups/files-20270301-033000.tar.age backups/db-20270301-033000.dump.age
   ```
   비대화 실행은 `--yes`를 붙인다. 운영 서버에 되돌릴 때는 먼저 `docker compose stop app worker`로 앱을 멈춘다.
5. `docker compose up -d` 로 전체를 올리고 확인한다: 학생 코드 로그인, 교사 로그인(TOTP), 강좌·명단 열람, 파일이 있으면 내려받기.
6. 소요 시간과 막힌 곳을 운영 노트에 적는다. 새 서버로 옮기는 실제 장애 복구 목표는 DNS 변경 포함 1시간이다.

복원에 실패하면: DB 복원은 한 트랜잭션이라 DB는 복원 전 상태로 남는다. 복호화 오류면 비밀키 파일과 백업 파일을 확인하고, `age -d -i 키 파일 > /dev/null` 로 따로 시험한다. 비밀키가 맞는데 열리지 않으면 같은 날짜의 다른 백업으로 시도한다.
