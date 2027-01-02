# 배포 점검과 백업·복구 절차

운영 서버(VPS)에 올릴 때와 학기마다 확인하는 절차. 보안 점검표는 ARCHITECTURE.md 7절, 운영 원칙은 기획서 탭 4("백업은 자동, 복구는 학기마다 한 번 연습").

실제 Docker로 하는 연습의 순서표는 `docs/deploy-rehearsal.md`에 있다.

## 0. 첫 배포 (빈 서버에서 교사 로그인까지)
1~6단계는 2026-12-28 로컬 연습(Docker Desktop, arm64, `SITE_DOMAIN=classroom.localhost`, 빈 볼륨)에서 교사 로그인까지 확인했다. DB 계정 분리(ADR 0030)의 `migrate` 서비스 명령(3·5단계)과 8절의 업데이트·"복원" 되돌리기는 2026-12-30 연습에서 확인했다(로그인·입력은 API로 했고 브라우저 화면 조작은 **미확인**). **실제 서버(amd64, 공인 도메인·인증서, 방화벽)에서는 아직 실행해 보지 않았다.** 모두 저장소 폴더에서 실행한다.

미리 준비할 것(서버에서만 가능, 미확인):
- **저장소를 비공개로 되돌린다(10절).** 배포 전에 끝낸다.
- Docker Engine과 compose 플러그인, 방화벽 22·80·443(1절).
- 도메인의 A 레코드를 서버 IP로. **AAAA 레코드는 넣지 않는다**(3절).
- 4GB 서버라면 스왑 2GB(12절).
- 저장소 받기: 비공개 저장소는 서버에서 만든 SSH 키를 GitHub 저장소의 **읽기 전용** 배포 키로 등록해 받는다(개인 계정 키나 토큰을 서버에 두지 않는다).

**비밀값 주의**: `docker compose config`와 `docker inspect`의 출력에는 `.env`의 비밀값이 그대로 나온다. 이슈·채팅·로그에 붙여 넣지 않는다.

1. `.env`를 만든다: `cp .env.example .env && chmod 600 .env`. 다음 값을 채운다.
   - `SITE_DOMAIN`: 실제 도메인. 비어 있으면 `docker compose`가 거부한다.
   - `POSTGRES_PASSWORD`: `openssl rand -hex 24`. 같은 값을 `DATABASE_URL`의 비밀번호 자리에도 넣는다(URL에 들어가므로 hex처럼 특수문자 없는 값).
   - `SESSION_SECRET`, `CODE_PEPPER`: 각각 `openssl rand -base64 48`. 4절의 8번처럼 사본을 보관한다.
   - `ANTHROPIC_API_KEY`: 11절. 비워 두면 AI 질답만 쓸 수 없다(연습은 비워 두고 했다).
   - `APP_DB_PASSWORD`, `WORKER_DB_PASSWORD`: 각각 `openssl rand -hex 24`. app·worker 컨테이너가 쓰는 DB 계정의 비밀번호다(ADR 0030). compose가 접속 주소에 끼워 넣으므로 특수문자를 쓰지 않는다.
2. 이미지를 만든다: `docker compose build`. 소요와 메모리는 12절.
   - DB 볼륨이 한 번 만들어진 뒤에는 `.env`의 `POSTGRES_PASSWORD`만 바꿔도 DB의 비밀번호는 바뀌지 않는다(처음 초기화할 때만 읽는다). 바꾸려면 psql 안에서 `\password <사용자>`로 먼저 바꾸고(명령줄에 비밀번호를 적으면 셸 기록에 남는다) `POSTGRES_PASSWORD`·`DATABASE_URL`을 맞춘다. `APP_DB_PASSWORD`·`WORKER_DB_PASSWORD`는 `.env`를 바꾸고 3번과 `docker compose up -d`를 실행하면 된다.
3. 마이그레이션, pg-boss 스키마, DB 계정·권한을 적용한다(`db`는 함께 뜬다).
   ```
   docker compose run --rm --build migrate
   ```
   마지막 줄에 `DB 권한을 맞췄습니다: classroom_app, classroom_worker`가 나와야 한다. `docker compose build`는 `migrate` 이미지를 만들지 않으므로 **`--build`를 빼지 않는다**(빼면 옛 마이그레이션·옛 권한 목록이 돈다).
4. 전체를 올린다: `docker compose up -d`. `docker compose ps`에서 다섯 서비스가 모두 `Up`이고(`Restarting`이 없다. converter는 변환을 끝낼 때마다 종료하고 다시 뜨므로 변환 직후에 잠깐 보일 수 있다), `docker compose logs worker`에 `worker ready`와 `렌더 백필: ... 실패 0`이 보여야 한다.
   - 3번을 빼먹으면 app의 DB 접속이 실패하고 worker는 `DB 권한이 없습니다` 또는 접속 오류로 재시작을 반복한다. 3번을 실행한 뒤 `docker compose restart app worker`.
5. 첫 owner 교사를 만든다. **`--password` 인자를 쓰지 않는다**(셸 기록에 남는다). 이메일을 묻고, 비밀번호(12자 이상)를 두 번 묻는데 입력은 화면에 보이지 않는다.
   ```
   docker compose run --rm --build migrate pnpm teacher:create
   ```
   `.env not found. Continuing without it.`는 정상이다(값은 compose가 환경변수로 넘긴다). `owner 교사를 만들었습니다`가 나오면 된다. owner 복구(`--recover <이메일>`)도 `docker compose run --rm --build migrate pnpm teacher:create --recover <이메일>`로 한다(복구는 연습하지 않았다).
6. `https://<도메인>/admin/login`에서 교사 로그인(이메일·비밀번호)을 확인한다. 연습에서는 로그인 API(`/api/auth/teacher`)가 200이었고, `docker compose down` 뒤 `docker compose up -d` 한 번으로 다시 떠서 같은 계정으로 로그인됐다(서버 재부팅은 미확인). `curl -s https://<도메인>/api/health`는 `{"status":"ok"}`여야 한다. 상태 감시에 이 주소를 쓴다(app과 DB 연결만 본다. worker·converter·백업은 보지 않는다. 외부 감시가 정상이어도 문서 변환(6절)과 디스크·백업(15절)은 따로 본다).
7. **학생에게 열기 전에** 3절(접속 IP), 4절(백업, 서버 밖 복사 확인까지), 9절(AI 응답), 11절(지출 한도)을 마친다.

**로컬에서 다시 연습할 때**: `.env`에 `SITE_DOMAIN=classroom.localhost`, `COMPOSE_PROJECT_NAME`(개발 환경과 다른 이름)을 두고, 커밋하지 않는 override 파일에 `caddy.ports: !override ["127.0.0.1:80:80", "127.0.0.1:443:443"]`를 넣어 `COMPOSE_FILE`로 함께 읽는다. 인증서는 Caddy 내부 CA라서 `docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .` 뒤 `curl --cacert root.crt`를 쓴다. 볼륨을 지우면 CA가 새로 만들어지므로 다시 복사한다.

## 1. 외부에 열린 것 확인 (DB 포트 비노출)
compose에서 호스트로 포트를 여는 서비스는 caddy(80, 443)뿐이다. `tests/unit/compose-ports.test.ts`가 이를 지킨다. 서버에서는 실제로도 확인한다.
- 서버에서: `docker compose ps` 의 PORTS 열에 caddy 외에는 `0.0.0.0:`이 없어야 한다. `ss -ltnp` 에 5432·3000이 없어야 한다.
- 서버 밖(교사 PC)에서: `nc -zv <서버 IP> 5432` 와 `nc -zv <서버 IP> 3000` 이 모두 실패해야 한다.
- 방화벽(ufw 등)은 22, 80, 443만 연다. 이것은 compose 설정과 별개의 두 번째 방어선이다.
- 확인함(날짜 2026-12-28, 로컬 연습): `docker compose ps`에서 호스트에 게시한 것은 caddy의 80·443뿐이고(연습용 override로 127.0.0.1), app 3000·db 5432는 게시되지 않았다. `ss`·서버 밖 `nc`·방화벽은 **미확인**(서버에서만 가능).

## 2. 보안 헤더 확인
Caddyfile의 `(security_headers)` snippet이 모든 `handle` 블록과 Caddy 오류 응답(`handle_errors`)에 걸려 있다. 헤더 정의는 `tests/unit/caddyfile.test.ts`가, 문법은 CI의 `caddy validate`가 확인한다. 서버에서는 실제 응답을 본다.
```
curl -sI https://<도메인>/ | grep -iE 'strict-transport|x-content-type|referrer-policy|content-security|permissions-policy|^server'
curl -si -X POST https://<도메인>/api/auth/student -H 'content-type: application/json' -d '{}' | grep -iE 'strict-transport|x-content-type|referrer-policy|content-security|permissions-policy|^server'
```
둘 다 HSTS(`max-age=86400; includeSubDomains`), `nosniff`, `strict-origin-when-cross-origin`, Content-Security-Policy, Permissions-Policy가 한 번씩 보이고, `Server` 헤더는 없어야 한다.
`curl -sI https://<도메인>/ | grep -i alt-svc`는 아무것도 내지 않아야 한다(UDP 443을 열지 않으므로 HTTP/3을 껐다, alt-svc가 없어야 한다).
CSP는 Caddy가 아니라 Next(`src/proxy.ts`, ADR 0019)가 내보내므로 두 명령 모두 한 줄씩 보여야 한다. 둘째(`/api/`)는 nonce 없는 `default-src 'none'; frame-ancestors 'none'...` 고정 정책이다. 첫 명령의 CSP는 `script-src`에 `nonce-`와 `strict-dynamic`, `frame-ancestors 'none'`가 있어야 하며, 두 번 실행하면 nonce가 달라야 한다. `unsafe-eval`이 보이면 개발 서버 설정이 운영에 섞인 것이다.
확인함(날짜 2026-12-28, 로컬 연습): 위 두 응답에 다섯 헤더가 보이고 `Server`가 없었으며, `/`의 CSP는 nonce가 요청마다 달랐고 `unsafe-eval`이 없었다. `-d '{}'` 요청의 상태는 400이다. 실제 도메인에서는 **미확인**.
- [ ] Caddy가 직접 만든 오류 응답에도 헤더가 붙는지 본다. 앱을 잠깐 멈추고(`docker compose stop app`) 같은 `curl -sI https://<도메인>/`로 502 응답의 헤더(CSP는 앱이 내보내므로 없는 것이 정상)를 확인한 뒤 `docker compose start app`. 본문이 한도(8KB)를 넘는 로그인 요청의 413 응답도 같은 방식으로 본다. `server`가 없고 CSP를 뺀 네 헤더가 있어야 한다. 확인함(날짜 2026-12-28, 로컬 연습): 처음에는 502·413 모두 보안 헤더가 없고 `server: Caddy`가 나가서 `handle_errors`를 더했고(이슈 182), 고친 뒤 둘 다 정상이었다. 실제 서버에서는 **미확인**.
- [ ] **HSTS를 1년으로 올린다.** HSTS는 한 번 받으면 브라우저가 그 기간 동안 HTTPS만 쓴다. 개통 초기에는 하루(`max-age=86400`)로 두고, 인증서 갱신과 두 학급의 실제 접속까지 문제가 없는 것을 확인한 뒤(1~2주) Caddyfile의 값을 `max-age=31536000; includeSubDomains`로 올리고 `tests/unit/caddyfile.test.ts`의 기대값도 맞춘다. 도메인이 바뀔 가능성이 있으면 올리지 않는다.

## 3. Caddy가 실제 접속 IP를 보는지 확인 (ADR 0012)
학생 로그인의 IP 상한(15분 200회)은 Caddy가 붙인 `X-Forwarded-For` 맨 오른쪽 값으로 센다. Docker 경로에서 모든 접속이 브리지 게이트웨이 주소(예: 172.18.0.1) 하나로 보이면 IP 상한이 사이트 전체 상한이 되어, 한 반이 오타를 내는 것만으로 전교가 15분 잠길 수 있다. 서버를 처음 올릴 때와 Docker·OS를 업그레이드한 뒤, IPv6를 켜거나 끌 때마다 확인한다.

로컬 연습(2026-12-28)에서는 확인하지 않았다(Docker Desktop의 접속 경로는 서버와 달라 결과가 의미 없다). **미확인**.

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
3. 서버 `.env`의 `BACKUP_AGE_RECIPIENT`에 공개키를 넣는다. cron에는 `.env`가 없으므로 backup.sh가 `.env`에서 해당 줄을 직접 읽는다(환경변수가 있으면 그것이 우선). 필요하면 아래 값도 넣는다.
   - `BACKUP_DIR`: 저장 폴더 (기본 `./backups`)
   - `BACKUP_KEEP`: DB 백업 보관 개수 (기본 30, 매일 1회면 30일치)
   - `BACKUP_KEEP_FILES`: 파일 볼륨 백업 보관 개수 (기본 7). 파일 백업은 한 벌이 크다(업로드가 쌓일수록 커진다). 80GB 디스크에 30벌은 감당이 안 되므로 DB와 따로 센다.
   - `BACKUP_OFFSITE_HOOK`: 서버 밖 복사 훅의 **절대경로** (7번). 상대경로나 PATH 이름은 거부한다.
   - `.env`와 훅 파일은 소유자만 쓸 수 있게 한다(`chmod 600 .env`, `chmod 700 /srv/classroom/offsite.sh`). 그룹·기타 사용자가 쓸 수 있으면 backup.sh가 거부한다. 다른 사용자가 이 파일을 고치면 cron 사용자 권한으로 코드를 실행시킬 수 있기 때문이다.
   - **cron을 root로 돌리지 않는다.** root로 돌리면 훅이나 `.env`의 변조가 곧 서버 전체의 권한 상승이 된다. docker 그룹에 속한 일반 사용자(예: 배포 계정)의 crontab에 건다.
4. 서버에 age를 설치한다(`apt install age`). 서버 시간대를 Asia/Seoul로 맞춘다(`timedatectl set-timezone Asia/Seoul`, 확인은 `timedatectl`). 스크립트의 파일 이름 시각은 시간대와 상관없이 서울 기준이지만, cron 시각은 시스템 시간대를 따른다.
5. 첫 실행으로 확인한다(`ssh -t` 터미널에서 직접 실행해도 된다). `./scripts/backup.sh` 후 `backups/`에 `db-날짜-시각.dump.age`, `files-날짜-시각.tar.age`가 생기고, `head -c 21 backups/db-*.age`가 `age-encryption.org/v1`이면 된다. 스크립트는 실행 권한이 있어야 한다(`ls -l scripts/*.sh`의 `x`).
6. 매일 새벽 실행하도록 cron에 건다(`crontab -e`, 스크립트를 쓸 수 있는 사용자로). 로그는 그 사용자가 쓸 수 있는 곳에 남긴다(`/var/log`는 일반 사용자가 쓸 수 없다).
   ```
   30 3 * * * cd /srv/classroom && ./scripts/backup.sh >> "$HOME/classroom-backup.log" 2>&1
   ```
   서버 밖 복사까지 이 한 번의 실행에서 끝나므로 복사용 cron을 따로 만들지 않는다(진행 중인 `.partial` 파일을 복사할 위험이 있다).
7. **서버 밖으로 복사한다.** 서버 디스크가 망가지면 같은 서버의 백업도 같이 사라지므로 `BACKUP_OFFSITE_HOOK`에 복사 스크립트(실행 파일)를 지정한다. backup.sh는 최종 백업 파일이 모두 만들어진 직후 훅에 그 파일들의 경로를 인자로 넘기고(`.partial`은 넘기지 않는다), 훅이 실패하면 오래된 백업 정리를 하지 않고 실패로 끝난다. 훅을 지정하지 않으면 경고 한 줄만 남기고 계속한다. rclone 예시(`/srv/classroom/offsite.sh`, `chmod +x`):
   ```
   #!/usr/bin/env bash
   set -euo pipefail
   # 인자로 받은 백업이 들어 있는 폴더를 통째로 copy한다. sync가 아니다: 서버에서 정리된 파일을 외부에서 지우지 않는다.
   # 폴더 단위라서 훅이 실패한 날의 파일도 다음 실행 때 자연히 따라잡는다. 이미 올라간 파일은 건너뛰고(--immutable은 같은 이름이
   # 다른 내용이면 덮어쓰지 않고 오류), 진행 중인 .partial은 include 패턴에 맞지 않아 복사되지 않는다.
   # --max-age 29d: 29일 넘은 파일(수정 시각 기준)은 올리지 않는다. 저장소가 지웠거나 숨긴 파일이 다시 올라가 기간을 새로 세는 것을 막는다.
   # 저장소가 파일을 목록에서 없애는(삭제·숨김) 일수는 이 값 이상이어야 한다. 더 짧게 걸면 이 값도 그 일수 이하로 낮춘다.
   rclone copy --immutable --max-age 29d --include 'db-*.age' --include 'files-*.age' "$(dirname "$1")" remote:classroom-backups
   ```
   - **외부 저장소의 키는 삭제 권한이 없는 것을 쓴다**(쓰기·업로드 전용 키 또는 B2 같은 object lock·버전 보존). 서버가 뚫려도 공격자가 외부 백업까지 지우지 못하게 하려는 것이다. 외부 저장소의 보관 기간 정리는 저장소 쪽 수명 규칙으로 한다.
   - **서버 밖 복사본은 30일 보관한다**(이슈 216, 개인정보 처리 안내의 값). 저장소 관리 화면에서 **서버에 둔 키가 아닌 관리자 계정으로** 이 폴더(버킷)에 다음 규칙을 건다. 업체마다 이름이 다르다(수명 주기, lifecycle, retention).
     - 버전 보존이 없으면: 올린 지 30일이 지난 파일을 삭제한다.
     - 버전 보존을 쓰면: **올린 지 29일 뒤 숨김(삭제 표시) + 1일 뒤 완전 삭제**로 건다(B2의 `daysFromUploadingToHiding` 29와 `daysFromHidingToDeleting` 1, S3의 만료 29일과 이전 버전 만료 1일). 숨기기만 하고 완전 삭제를 걸지 않으면 이전 버전으로 계속 남는다. 숨김을 29일보다 짧게 걸면 목록에서 사라진 파일을 훅이 다시 올리므로 훅의 `--max-age`도 그 일수 이하로 낮춘다.
     - rclone이 아닌 도구를 써도 원칙은 같다: **29일 넘은 파일은 올리지 않는다.**
     - 수명 규칙은 하루 단위로 돌아 실제 삭제가 하루이틀 늦을 수 있다.
     - object lock(삭제 금지 기간)을 쓰면 29일 이하로 둔다. 잠긴 파일은 수명 규칙이 지우지 못한다.
     - 고른 저장소에 이런 규칙이 없으면 그 저장소를 쓰지 않는다.
   - **백업이 멈춘 것을 알면 먼저 저장소의 수명 규칙을 끈다.** 규칙은 새 백업이 없어도 지우므로 30일 넘게 멈추면 서버 밖 복사본이 모두 사라진다. 백업이 다시 올라간 것을 확인하면 규칙을 다시 켠다.
   - 암호문이라 외부에 둬도 되지만, **비밀키**는 외부 저장소에도 두지 않는다.
   - **훅이 계속 실패하면 오래된 백업 정리(prune)가 멈춰 서버 디스크가 찬다.** 실패한 날에 오래된 백업까지 잃지 않으려는 의도적인 동작이지만, 방치하면 디스크 15% 미만 경고(기획서 탭 4)에 이른다. cron 로그에 `서버 밖 복사 훅 실패`가 이틀 연속 보이면 원인(외부 저장소 키 만료·용량·네트워크)을 바로 고친다. 고친 뒤 첫 실행은 폴더 단위 copy라 밀린 파일을 한꺼번에 올리고, 이어서 정리가 재개된다.
   - **실제 명단을 넣기 전에 훅을 켜고 바로 아래 확인까지 마친다.** 훅이 없어도 backup.sh는 `경고: BACKUP_OFFSITE_HOOK가 없어` 한 줄만 남기고 성공하므로, `완료`만 보고 넘어가지 않는다.
   - [ ] 실제로 복사됐는지 확인한다. 첫 실행 후 외부 저장소에 오늘 날짜의 `db-*.dump.age`와 `files-*.tar.age`가 있고 크기가 서버의 파일과 같은지 본다. 훅이 실패하면 cron 로그에 `서버 밖 복사 훅 실패`가 남는다.
   - [ ] 수명 규칙이 실제로 지우는지 확인한다. 복사를 시작한 지 33일 이후에 한 번, 그 뒤로는 **2주마다** `rclone lsf --min-age 33d remote:classroom-backups`를 본다. 평소에는 아무것도 나오지 않아야 한다. 이 명령은 올린 날이 아니라 **파일이 만들어진 시각(수정 시각)** 으로 재므로, 훅이 실패해 밀렸다가 한꺼번에 올린 파일은 올린 지 30일이 되기 전에도 나온다(오탐). 나온 파일은 저장소 관리 화면에서 올린 날을 보고 31일이 넘었는지 판단한다. 버전 보존을 쓰면 관리 화면에서 31일 넘은 이전 버전이 없는지도 본다(명령으로 보는 방법은 업체마다 다르다). 저장소를 정하기 전이라 이 절차는 **미확인**이다.
8. **`.env`도 별도로 보관한다.** 백업에는 `.env`가 들어 있지 않다. `CODE_PEPPER`를 잃으면 DB를 복원해도 학생 코드 로그인이 동작하지 않고, `SESSION_SECRET`을 잃으면 신뢰 기기 표시와 로그인 잠금 기록이 모두 무효가 된다. 비밀 관리 방식(교사 PC의 비밀번호 관리자)으로 `.env` 사본을 비밀키와 같은 수준으로 보관한다.

DB 백업에는 pg-boss 큐 스키마(`pgboss`)를 담지 않는다(이슈 183). 날짜별 파티션 표가 있으면 `pg_restore --clean`이 `cannot drop inherited constraint`로 실패했기 때문이다. 큐 스키마는 복원 뒤의 `migrate`가 만들고 예약은 worker가 시작할 때 다시 만들며, 대기 중이던 변환은 주기 정리가 다시 넣는다. 다만 올린 지 24시간이 지난 변환 대기 파일은 failed가 되니 교사가 다시 올린다.

**백업 실패와 디스크 부족 알아차리기** (**개통 전에 정한다.** 아직 정하지 않았고 설치하지 않았다. 점검만으로는 늦게 알고, 서버 밖 복사본은 30일 뒤 지워진다)
| 선택지 | 잡는 것 | 필요한 것 |
|---|---|---|
| A. 성공 신호 감시(dead man's switch): backup.sh가 성공하고 디스크 여유가 15% 이상일 때만 감시 서비스에 신호를 보내고, 신호가 없으면 메일이 온다 | cron 실패, 훅 실패, 디스크 부족, 서버 정지 | 외부 서비스 가입(healthchecks.io 같은 것), cron 한 줄 |
| B. 서버에서 직접 메일 | cron 실패, 디스크 부족. 서버가 멈추면 못 잡는다 | 메일 발송 계정(SMTP)과 그 비밀값을 서버에 보관 |
| C. 사이트 안 owner 알림 | 디스크 부족. 앱이 멈추면 못 잡는다 | 코드 변경(ADR 필요) |
| D. VPS 업체의 디스크 경보 | 디스크 부족만 | 업체가 제공하는지에 달렸다 |

추천은 **A**다. 서버가 통째로 멈춘 경우까지 잡고 서버에 둘 비밀이 신호 주소 하나뿐이다. 신호에는 백업 파일이나 학생 정보를 싣지 않는다.
- 비용(healthchecks.io를 쓸 때): 무료 요금제 월 0달러, 작업 20개까지(2026-12-28 요금 페이지 기준). 가입하지 않았다.
- 업체에 가는 정보: 서버 IP와 실행 시각.
- 한계: `BACKUP_OFFSITE_HOOK`이 없으면 backup.sh는 경고만 내고 성공하므로, 서버 밖 복사가 빠진 상태는 잡지 못한다.

보존 기간과 백업(ADR 0023): 정리 잡이 지운 감사 기록(1년)·읽은 알림(90일)·읽지 않은 알림(1년)·끝난 로그인 세션과 「이 기기 기억」(30일)·로그인 실패·횟수 기록(90일)·AI 기록(1년)은 백업 보관 기간 동안 백업에만 남는다. 백업을 복구하면 지운 행이 되살아나지만 다음 날 03:30 KST 정리 잡이 다시 지운다.

**손으로 따로 받은 백업**(`backups/before-update-*`, `backups/before-restore`)은 `backup.sh`의 보관 개수 정리가 닿지 않는다. 업데이트·복구를 확인하면 바로 지운다. **늦어도 `files-*`는 7일, `db-*`는 30일** 안에 지운다(개인정보 처리 안내의 값). 훅을 썼다면 서버 밖에도 올라가며 거기서는 수명 규칙이 지운다. 남겨 두면 지운 학생 자료가 백업에만 남는 기간(14절)이 지켜지지 않는다.

**2주마다 점검**: 외부 저장소에 어제 날짜 백업이 있는지, 서버의 `backups/` 크기가 보관 개수에 맞게 유지되는지(정리가 멈추지 않았는지) 본다. 이 점검이 빠지면 실패한 cron을 모른 채 지나간다.

## 5. 복구 리허설 (학기 1회, 30분)
복구해 보지 않은 백업은 없는 것과 같다. 빈 환경(교사 PC의 Docker 또는 임시 VPS)에서 한다. 운영 서버를 건드리지 않는다.
1. age를 설치한다(`apt install age`, macOS는 `brew install age`). 저장소를 받고 `.env`를 준비한다(운영 `.env` 사본. 4절의 8번). `docker compose build`.
   - **리허설용 사본에서는 `SITE_DOMAIN`을 바꾼다**(교사 PC면 `classroom.localhost`, 0절의 "로컬에서 다시 연습할 때"). 운영 도메인을 그대로 두면 인증서를 받지 못해 로그인을 확인할 수 없다. `BACKUP_OFFSITE_HOOK` 줄은 지우고 **`ANTHROPIC_API_KEY`는 비운다**(리허설에서 유료 호출이 나가지 않게). 실제 장애 복구에서는 도메인을 그대로 두고 DNS를 새 서버로 옮긴다.
   - 원본 환경과 같은 컴퓨터라면 `COMPOSE_PROJECT_NAME`을 다르게 두고, 80·443이 겹치므로 원본을 `docker compose stop`으로 내린다.
2. 외부 저장소에서 가장 최근의 `db-*.dump.age`, `files-*.tar.age`와 같은 시각의 쌍을 가져온다. 비밀키 파일도 가져온다.
3. `docker compose up -d db` 로 DB만 올리고 준비될 때까지 기다린다.
   ```
   docker compose up -d db
   until docker compose exec db sh -c 'pg_isready -q -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; do sleep 1; done
   ```
4. 복원한다. 리허설은 새 환경의 빈 DB에 하므로 **`--clean`을 쓰지 않는다**. 운영 서버 터미널에 잘못 붙여 넣어도 이미 데이터가 있는 DB에서는 "객체가 이미 있다"는 오류로 안전하게 실패한다. 화면에 이 컴퓨터 이름, 복원 대상, 실제 DB 이름이 나오니 맞는지 읽고 `restore`를 입력한다.
   ```
   ./scripts/restore.sh --identity ~/classroom-backup-key.txt \
     --files backups/files-20270301-033000.tar.age backups/db-20270301-033000.dump.age
   ```
   - 비대화 실행은 `--yes`를 붙인다.
   - docker 모드에서 app 또는 worker가 실행 중이거나 재시작 중(restarting)이면 스크립트가 거부한다. 먼저 `docker compose stop app worker`.
   - **실제 장애 복구처럼 이미 객체가 있는 DB에 덮어써야 할 때만** `--clean`을 붙인다. 이때는 `restore` 대신 화면에 보인 값(이 컴퓨터 이름과 compose 프로젝트 이름, 예: `server1 classroom`)을 직접 입력해야 한다. 운영과 리허설이 같은 `.env`(같은 DB 이름)를 쓸 수 있어 DB 이름으로는 구분이 되지 않기 때문이다.
   - **`--clean`은 백업과 DB의 스키마 버전이 같을 때만 쓴다.** DB에만 있는 마이그레이션이 있으면 스크립트가 아무것도 바꾸기 전에 거부한다. 버전이 다르면 다음 순서로 DB를 새로 만들어 복원한다.
     1. `docker compose ls`와 `hostname`으로 프로젝트와 서버를 확인하고 `docker compose stop app worker`.
     2. 지금 상태를 백업한다. 고르려던 옛 백업이 보관 개수 정리에 지워지지 않게 다른 폴더에 받는다: `BACKUP_DIR="$PWD/backups/before-restore" ./scripts/backup.sh`. **DB를 지우기 전에 그 폴더에 `db-*`와 `files-*` 두 파일이 생겼고 `완료`가 나왔는지 확인한다.**
     3. DB를 새로 만든다(**지금 DB가 지워진다**).
        ```
        docker compose exec -T db sh -c 'dropdb --force -U "$POSTGRES_USER" --maintenance-db=postgres "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" --maintenance-db=postgres "$POSTGRES_DB"'
        ```
     4. 위의 복원 명령을 `--clean` 없이 실행한다.
     5. 복원 끝에 `migrate`가 성공했는지 보고(5번) 6번의 재적용을 한 뒤 앱을 올린다.
   - **옛 백업으로 되돌리면 그 뒤에 올라온 파일은 DB에 기록이 없어 worker 정리가 지운다.** worker를 켜기 전에 현재 볼륨을 백업해 둔다(위 2번의 백업에 파일 볼륨이 들어 있다).
5. docker 모드의 `restore.sh`는 복원에 성공하면 `docker compose run --rm --build migrate`를 스스로 실행한다(마이그레이션, pg-boss 스키마, app·worker 계정 권한). 마지막에 `DB 권한을 맞췄습니다`가 보여야 한다. 실패하면 app·worker를 켜지 말고 원인을 고친 뒤 같은 명령을 실행한다. 복원한 DB에는 이 단계 전까지 두 계정의 권한이 없거나 어긋나 있다(`--clean`이면 app은 정상으로 보이고 worker만 시작하지 못한다). 빈 서버에서도 이 명령이 계정을 만든다.
6. **앱을 열기 전에** 운영 노트의 삭제 목록을 다시 적용한다(14절 "복구 뒤 재적용", 5번의 마이그레이션 뒤). 복원은 지웠던 학생을 되살린다. 리허설은 운영 노트에 줄이 있을 때만 한다. 백업 뒤에 푼 두 과목 묶음도 되살아나므로, 앱을 연 뒤 교사가 「두 과목 학생 묶기」의 묶은 목록을 확인하고 잘못 묶인 것을 푼다(ADR 0038). AI 한도는 백업 때의 값이 되므로 「학교 전체 AI」의 「한도」를 확인한다(ADR 0039).
7. `docker compose up -d` 로 전체를 올리고 확인한다: `/api/health`, `docker compose ps`의 다섯 서비스, 학생 코드 로그인, 교사 로그인(이메일·비밀번호), 강좌·명단 열람, 파일이 있으면 내려받기, `docker compose logs worker`의 `worker ready`, 교사 화면에서 docx 하나를 올려 변환되는지.
8. 소요 시간과 막힌 곳을 운영 노트에 적는다. 새 서버로 옮기는 실제 장애 복구 목표는 DNS 변경 포함 1시간이다.
9. **뒷정리를 한다.** 받아 온 비밀키 사본을 지운다(원본 보관처 두 곳은 그대로 둔다).
   - 리허설이면 `docker compose ls`로 프로젝트 이름을 확인하고, **리허설 폴더에서만** `docker compose down -v`를 실행한다. 이어서 그 폴더의 `.env` 사본과 받은 백업 파일을 지운다.
   - **운영 서버에서는 `docker compose down -v`를 실행하지 않는다**(DB와 업로드 파일이 모두 지워진다). 장애 복구 뒤에는 `.env`를 두고, 따로 받아 온 비밀키와 백업 사본만 지운다.

확인함(날짜 2026-12-28, 로컬 연습, arm64 맥, 가상 학생 3명·파일 10개의 작은 자료):
- 훅(로컬 폴더로 복사하는 시험 스크립트)이 받은 쌍을 다른 compose 프로젝트의 빈 볼륨에 복원했다. public 표 31개의 행 수와 파일 해시가 원본과 같았고, 교사·학생 코드 로그인, 명단, 엔트리 내용, 첨부 내려받기가 정상이었다.
- 복원 뒤 worker: 새 docx 변환 `ready`, 주기 정리와 보존 정리 작업 `completed`, 예약 두 건이 다시 생겼다.
- 실패 경로: app이 떠 있으면 거부, 틀린 비밀키와 `--clean` 없는 재복원은 실패하고 DB가 바뀌지 않았다. `--clean`(호스트 이름 입력)은 성공했다.
- 소요: 백업 2초, `build` 112초, DB 기동과 복원까지 4초, 전체 기동과 확인까지 약 2분 10초. 빈 서버의 첫 빌드는 더 걸리고(12절), 실제 자료 크기의 복원 시간과 서버 이전·DNS 변경은 **미확인**.

DB 복원에 실패하면: DB 복원은 한 트랜잭션이라 DB는 복원 전 상태로 남는다. 복호화 오류면 비밀키 파일과 백업 파일을 확인하고, `age -d -i 키 파일 > /dev/null` 로 따로 시험한다. 비밀키가 맞는데 열리지 않으면 같은 날짜의 다른 백업으로 시도한다.

파일 복원에 실패하면(`파일 복원 실패`): **DB는 이미 백업 시점으로 바뀌었고** 파일은 일부만 풀렸을 수 있다. app·worker를 켜지 말고(worker 정리가 기록과 맞지 않는 파일을 지운다) 원인(디스크 여유, 권한)을 고친 뒤 같은 명령을 `--clean`으로 다시 실행한다.

## 6. 문서 변환 운영 (ADR 0018 3절, ADR 0032)
docx·xlsx는 converter 컨테이너의 LibreOffice가 pdf 변환본을 만들고 worker가 받아 저장한다. converter에는 네트워크·파일 볼륨·DB 비밀번호가 없고, 변환 한 건마다 종료하고 다시 뜬다(정상). `file_blobs.status`가 queued(대기)·ready(완료)·failed(실패)다.
- [ ] 배포 때: `docker compose exec worker sh -c 'echo $SESSION_SECRET$ANTHROPIC_API_KEY'`가 비어 있어야 한다(worker에는 `DATABASE_URL`·`FILES_DIR`·`CONVERTER_DIR`·`TZ`만 준다). `docker compose exec app sh -c 'echo $POSTGRES_PASSWORD$WORKER_DB_PASSWORD'`도 비어 있어야 하고, `docker compose exec worker sh -c 'u=${DATABASE_URL#*//}; echo "${u%%:*}"'`가 `classroom_worker`여야 한다. worker가 외부로 나가지 못하는지도 본다: `docker compose exec worker node -e "fetch('https://example.com').then(()=>console.log('열려 있음'),()=>console.log('막힘'))"`가 `막힘`이어야 한다(`worker_net`은 internal 네트워크). 확인함(날짜 2026-12-28, 로컬 연습): 환경변수는 비어 있었고(`CODE_PEPPER`도) 결과는 `막힘`이었다.
- [ ] 배포 때 converter 격리: `docker compose ps converter`가 `Up`이고, `docker compose exec converter sh -c 'ls /data; echo $DATABASE_URL'`이 파일 없음과 빈 줄이어야 하며, `docker inspect -f '{{.HostConfig.NetworkMode}}' "$(docker compose ps -q converter)"`가 `none`이어야 한다. 서버에서는 **미확인**(같은 확인은 CI의 `soffice` 작업이 자동으로 한다).
- **converter가 꺼져 있으면** worker 로그에 `변환기가 응답하지 않습니다`가 남고 파일은 queued로 남는다. `docker compose logs converter`를 보고 `docker compose up -d converter`로 올리면 다시 시도한다. 24시간을 넘기면 failed가 된다.
- **변환 중에 converter만 다시 만들면** 그 문서는 failed가 된다. 평소 배포 순서(8절, worker를 먼저 멈춘다)로 하면 몇 분 뒤 다시 변환된다.
- 변환 확인: 교사 화면에서 docx·xlsx를 하나씩 올려 `ready`가 되는지 본다(`docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "select original_name, status from file_blobs"'`). 확인함(날짜 2026-12-28, 로컬 연습): `scripts/fixtures`의 `lesson-notes.docx`·`score-table.xlsx`를 업로드 API로 올려 둘 다 `ready`. 변환본의 한글 모양은 눈으로 보지 않았다(**미확인**).
- **실패 처리**: 변환이 실패(failed)하면 학생에게는 원본 다운로드만 제공되고, 교사 화면에 실패가 표시된다. 재변환 경로는 없다. 교사가 파일을 다시 올린다.
- **worker 장기 중단**: worker가 24시간 넘게 멈춰 있으면, 그동안 올라온 docx·xlsx 중 한 번도 변환을 시도하지 못한 파일도 worker가 다시 뜬 뒤 첫 정리(10분 안)에서 failed가 된다(기준이 `created_at`이다). 장기 중단 뒤에는 최근 올린 자료의 변환 상태를 교사에게 확인해 달라고 알리고, 필요하면 다시 올리게 한다.
- 변환·정리 로그는 `docker compose logs worker`에 `[worker]`로, 변환기의 작업 결과는 `docker compose logs converter`에 `[converter]`로 남는다. 변환 실패는 이유가 한 줄로, 정리는 지운 수가 10분 주기로(0이면 생략) 찍힌다.

## 7. 마크다운 렌더 결과 캐시 (ADR 0020)
문항·자료의 렌더 결과(`body_html` 등)는 저장할 때 만들어 두고, 학생·교사의 읽기는 렌더하지 않는다. 열은 마이그레이션이 더하고 값은 worker가 채운다.
- [ ] 이 마이그레이션(`20261106090000_render_cache`)을 처음 올린 배포 뒤, 그리고 렌더러 규칙을 바꿔 `render.ts`의 `RENDER_VERSION`을 올린 배포 뒤에는 **worker를 재시작**한다(8절의 순서를 따르면 7번의 `up -d`가 새 worker를 띄운다). worker는 시작할 때 캐시가 없는 문항·자료를 모두 렌더해 쓴다. 확인: `docker compose logs worker | grep "렌더 백필"`에 `실패 0`이 한 줄 보여야 한다. **백필 로그를 확인한 뒤에 수업(학생 접속)을 열어 둔다.** 확인함(날짜 2026-12-28, 로컬 연습): 빈 DB에서 `문항 0·자료 0개, 실패 0`. 문항·자료가 있는 상태의 백필은 **미확인**.
- 백필을 건너뛰어도 서비스는 동작한다: 캐시가 없는 행은 처음 읽을 때 한 번 렌더해 저장한다(그 요청이 첫 렌더 비용을 치른다, 풀 안에서 1.5초 이하). 다만 첫 읽기가 느리므로 수업 시간 전에 백필을 끝내 둔다.
- 확인 SQL: `SELECT count(*) FROM problems WHERE render_version <> <RENDER_VERSION>;` 와 `materials`가 0이어야 한다.
- 서버 로그에 `render_busy`(503)가 반복되면 렌더 대기열(8)이 찬 것이다. 한 교사가 아주 복잡한 글을 연달아 저장하고 있는지 본다(시간 제한 1.5초가 지나면 그 글은 400 `markdown_too_expensive`로 거절된다).

## 8. 업데이트와 되돌리기 (ADR 0021, ADR 0030)
서비스 이름은 `docker-compose.yml`의 `caddy`·`app`·`worker`·`converter`·`db`이고, `migrate`는 일회성 명령용이다. 업데이트, 되돌리기의 "복원", 다시 올리기는 2026-12-30 로컬 연습(arm64 맥, 가상 자료, 저장본 종류를 더한 마이그레이션 1개)에서 돌렸다. "코드만", `migrate`를 포기할 때, 계정 분리 전 버전, 서버는 **미확인**이다.

### 업데이트
**수업이 없는 시간에 한다.** 4번부터 7번까지 사이트가 닫힌다.
1. **`git switch`·`git pull` 전에** 지금 커밋을 적는다(`git rev-parse --short HEAD`, 아래의 `<이전 커밋>`).
2. `git pull`. `git diff <이전 커밋> -- .env.example`을 보고 새 변수를 `.env`에 **먼저** 채운다. compose의 필수 변수가 비면 `stop`을 포함한 모든 `docker compose` 명령이 거부한다(계정 분리 전 버전에서 올릴 때: `APP_DB_PASSWORD`·`WORKER_DB_PASSWORD`).
3. `docker compose build`. 옛 앱이 떠 있는 채로 만든다(12절의 메모리).
4. `docker compose stop app worker`. db·caddy는 둔다(이 동안 caddy는 502를 낸다). **옛 앱이 떠 있는 동안 마이그레이션을 적용하지 않는다.** 이때 변환 중이던 문서는 다시 올린 뒤 몇 분(연습에서 약 7분) 동안 queued로 있다가 다시 변환된다.
5. **앱을 멈춘 뒤에** 백업을 따로 받는다: `BACKUP_DIR="$PWD/backups/before-update-<이전 커밋>" ./scripts/backup.sh`. `완료`와 `db-*`·`files-*` 두 파일을 확인한다. 되돌릴 때 이 백업을 쓴다(앱이 떠 있을 때 받은 백업을 쓰면 그 뒤에 학생이 쓴 글이 사라진다). **백업이 실패하면 여기서 멈추고** `docker compose start app worker`로 멈춰 둔 옛 컨테이너를 다시 연다. `up -d`는 3번의 새 이미지로 띄우므로 쓰지 않는다. 이어서 아래 표의 2번째 줄로 작업 폴더와 이미지를 이전 커밋으로 돌린다.
6. `docker compose run --rm --build migrate`. app 이미지에는 Prisma CLI가 없어 `migrate` 서비스로 돌린다. `--build`를 빼지 않는다. 마지막 줄은 `DB 권한을 맞췄습니다`다. worker가 쓰는 권한이 바뀐 배포에서 이 단계를 빠뜨리면 worker가 `DB 권한이 없습니다`로 시작하지 않는다. **그 밖의 배포에서는 다섯 서비스가 `Up`이고 `/api/health`도 정상이라 알아차리기 어렵다**(연습에서 `migrate` 없이 올리니 학생의 자동 저장과 저장본 목록이 500이었다). **실패하면 `up -d`를 하지 않고** 아래 표를 본다. **7번을 6번보다 먼저 하지 않는다**(`git pull` 뒤 `up -d --build` 한 번으로 올리지 않는다). 새 앱이 옛 DB에 붙으면, 새 표·열·값(예: 저장본 종류)을 쓰는 버전에서는 학생의 자동 저장까지 실패할 수 있다.
7. `docker compose up -d`. **`Caddyfile`이 바뀐 배포는 이어서 `docker compose up -d --force-recreate caddy`를 실행한다.** 파일만 바뀌면 `up -d`는 caddy를 다시 띄우지 않아 옛 설정이 계속 적용된다(2026-12-28 로컬 연습에서 확인).
8. `docker compose ps`(다섯 서비스 `Up`), `docker compose logs worker`의 `worker ready`, `/api/health`, 교사·학생 로그인을 확인한다. `/api/health`는 스키마가 맞는지 보지 않는다. 학생 자료를 건드리지 않는 확인은 `docker compose run --rm --build migrate pnpm exec prisma migrate status`이고 `Database schema is up to date!`가 나와야 한다. 가상 학생이 있으면 시트 한 칸을 **두 번** 저장해 본다(두 번째는 값을 바꾼다. 시트를 처음 만드는 저장은 `migrate`가 빠져도 성공한다). 시간표나 마감으로 닫혀 있으면 저장이 거절된다.

`20261107090000_remove_teacher_totp`가 아직 적용되지 않은 DB는 4번을 반드시 지킨다. 옛 앱이 DELETE 뒤에 넣은 비밀번호만 통과한 세션 행이 정식 세션과 구별되지 않게 된다. 이 마이그레이션은 저장된 TOTP 비밀을 지운다. 적용 뒤 `teachers` 표에 `totp_` 열이 없어야 한다.

### 되돌리기
이 문서는 `git switch`를 하기 전에 따로 열어 둔다(전환하면 저장소의 문서도 옛것이 된다). 시작하기 전에 본다.
- **AI 한도를 화면에서 바꾸기(ADR 0039) 전 버전으로 되돌릴 때**: 옛 코드는 저장한 값을 무시하고 `.env`의 `AI_MONTHLY_BUDGET_USD`·`AI_DAILY_LIMIT_PER_STUDENT`(없으면 90·30)를 쓴다. 낮춰 둔 값을 지키려면 되돌리기 전에 `.env`에 옮긴다. 화면에서 낮춘 예산 때문에 선 이번 달 차단은 옛 코드에서도 남으므로, **되돌리기 전에 「한도」에서 예산을 올려 지운다**.
- **삭제 재적용 스크립트가 없는 버전으로는 운영을 되돌리지 않는다.** `git cat-file -e <이전 커밋>:scripts/reapply-erasures.ts`가 오류 없이 끝나야 한다. 없으면 복원 뒤에 지운 학생을 다시 지울 수 없다.
- **계정 분리(ADR 0030) 전 버전으로 되돌릴 때**: 먼저 `docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT id, command, status FROM pgboss.bam WHERE status <> '\''completed'\''"'`가 0행인지 본다. 옛 코드는 superuser로 접속해 남은 명령을 실행한다. 0행이 아니면 되돌리지 말고 내용을 확인한다. 그 버전에는 `migrate` 서비스가 없으므로 아래의 `migrate` 대신 그 커밋의 점검표를 따른다.

**업데이트를 어디까지 했는지**로 고른다. `<이전 커밋>`은 업데이트 전에 돌던 버전이어야 한다. `git reflog -10`에서 이번 업데이트의 `git switch master`·`git pull`보다 앞의 커밋인지 확인한다. 되돌린 뒤에 다시 한 업데이트라면 pull 바로 앞 줄이 아니라 가장 최근 `checkout: moving from <커밋> to master`의 `<커밋>`이다. `before-update-<커밋>` 폴더 이름은 1번에서 적은 값이라 1번을 잘못 적은 것은 잡지 못한다.

| 어디까지 했나 | DB | 할 일 |
|---|---|---|
| 1~3번(`build` 실패 포함) | 그대로 | **복원하지 않는다.** 앱은 옛 컨테이너로 돌고 있다. `git switch --detach <이전 커밋>` → `docker compose build`(다음 `up -d`가 새 이미지를 띄우지 않게) |
| 4·5번(멈춘 뒤, `migrate` 전) | 그대로 | **복원하지 않는다.** `git switch --detach <이전 커밋>` → `docker compose build`(이미지가 새것으로 바뀌어 빼면 안 된다) → `docker compose up -d` |
| 6번 `migrate` 실패 | 일부가 바뀌었을 수 있다 | `up -d`를 하지 않는다. 원인을 고쳐 같은 명령을 다시 실행한다. **포기할 때만** 아래 "`migrate`를 포기할 때"를 본다 |
| 6번 성공 뒤부터 | 새 스키마 | `git diff --stat <이전 커밋> HEAD -- prisma/migrations`를 본다. 차이가 없으면 "코드만", 있으면 "복원" |

**`migrate`를 포기할 때**: `docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY started_at DESC LIMIT 15"'`의 이름을 `git ls-tree --name-only <이전 커밋> prisma/migrations/`와 견준다. 이전 커밋에 없는 줄이 **하나라도 있으면(끝나지 않은 실패 줄 포함)** "복원", 없으면 표의 4·5번 줄대로 한다. 다만 pg-boss 버전이 바뀐 배포(`git diff <이전 커밋> HEAD -- package.json pnpm-lock.yaml`에 `pg-boss` 줄이 있다. `package.json`이 범위(`^`)라 lock 파일만 바뀌어도 오른다)에서 6번이 실패했으면 `_prisma_migrations`에 새 줄이 없어도 "복원"으로 간다(`pgboss` 스키마의 변경은 거기에 남지 않는다). 실패한 줄이 남으면 Prisma는 재실행을 거부한다(P3009). 남은 변경을 확인하지 않고 줄을 지우거나 해결 처리하지 않는다.

**코드만**: `git switch --detach <이전 커밋>` → `docker compose build` → `docker compose stop app worker` → `docker compose run --rm --build migrate` → `docker compose up -d --remove-orphans`.

**복원** (마이그레이션을 거꾸로 돌리는 명령은 없어 업데이트 5번의 백업을 복원한다. **그 백업 뒤에 입력된 자료는 사라진다**):
1. 지금 커밋을 적고 `docker compose stop app worker`. 지금 상태를 받아 둔다: `BACKUP_DIR="$PWD/backups/before-restore" ./scripts/backup.sh`. 두 파일과 `완료`를 확인한 뒤에 다음으로 간다.
2. `git switch --detach <이전 커밋>` → `docker compose build`.
3. 비밀키를 잠깐 가져와, DB를 지우기 전에 `before-update-<이전 커밋>`의 두 파일이 열리는지 본다: `age -d -i <비밀키> <파일> > /dev/null`(파일마다).
4. 5절 4번의 방법으로 DB를 새로 만들고(dropdb·createdb) 그 두 파일을 `--clean` 없이 복원한다. 끝나면 비밀키 사본을 지운다.
5. 삭제 목록을 다시 적용한다(14절). 그 뒤 `docker compose up -d --remove-orphans`, `Caddyfile`이 달라졌으면 `--force-recreate caddy`.

`--remove-orphans`를 빼면 이전 버전에 없는 서비스(예: ADR 0032 이전의 converter)의 컨테이너가 남는다. queued였던 파일은 이전 worker가 변환한다. 다시 최신으로 갈 때는 `git switch master` **전에** 지금 커밋을 적는다(업데이트 1번). 그다음 `git switch master`를 하고 2번부터 한다.

## 9. AI 응답 SSE와 Caddy 압축 (ADR 0024)
- [ ] 운영 배포 뒤 학생 질문 하나로 확인한다. Caddy의 `encode zstd gzip`이 AI 응답(`text/event-stream`, `Cache-Control: no-transform`)을 버퍼링하지 않아야 한다. 글자가 조금씩 나오면 정상이고, 한 번에 나오면 Caddyfile에서 event-stream을 encode 대상에서 뺀다. 로컬 연습(2026-12-28)은 API 키 없이 해서 **미확인**.

## 10. 저장소를 비공개로 되돌리기
CI 무료 한도 때문에 저장소는 제작 기간(2026-12-28부터)에만 공개한다. 실제 학생 자료를 다루거나 운영 서버에 배포하기 전에 비공개로 되돌린다.
- [ ] 되돌리기 전에 포크가 있는지 본다: `gh repo view totemism1122/classroom --json forkCount`. 비공개로 바꿔도 공개 기간에 만들어진 포크와 복제본은 회수되지 않으므로, 0이 아니면 그 사실을 기록하고 필요한 조치를 정한다.
- [ ] 공개 기간의 커밋·이슈·PR·Actions 로그에 키, 실제 학생 자료, 서버 주소가 올라가지 않았는지 확인한다. 키가 올라갔으면 지우는 것으로 끝내지 말고 **폐기하고 새로 만든다**(Anthropic Console과 `.env`의 값을 함께 교체). `CODE_PEPPER`·`SESSION_SECRET`이 올라갔으면 학생 코드를 발급하기 전에 새 값으로 바꾼다. 발급 뒤에 `CODE_PEPPER`를 바꾸면 코드를 모두 다시 발급해야 한다(4절).
- [ ] 비공개로 전환한다: `gh repo edit totemism1122/classroom --visibility private --accept-visibility-change-consequences`. 그 뒤 `gh repo view totemism1122/classroom --json visibility`가 `PRIVATE`인지 본다.
- [ ] 비공개가 되면 Actions 무료 한도가 다시 적용된다. 한도가 바닥나면 CI가 몇 초 만에 결제 오류로 실패하므로, 배포 전에 한도 상태를 확인하고 필요하면 결제 한도를 정한 뒤 진행한다.

## 11. 운영용 AI 키 준비 (ADR 0004)
**사용자가 직접** 아래 순서로 한다. 2~5번의 메뉴 위치는 2026-12-30 Claude 공식 문서 기준이고 화면에서는 **미확인**이다.
- [ ] 1. 운영 키를 만들 Console 조직이 claude.ai 결제 설정에서 구독의 월 API 크레딧에 연결됐는지 확인한다. ADR 0004의 월 예산(기본 $90, 화면에서는 낮추기만 한다)은 이 크레딧 안에서 쓰는 것을 전제로 하며, 연결하지 않으면 별도로 결제된다.
- [ ] 2. 이 사이트 전용 워크스페이스를 만든다: `platform.claude.com/settings/workspaces`의 **Create workspace**. 기본(default) 워크스페이스의 한도는 일부 사용량을 세거나 막지 못할 수 있다.
- [ ] 3. 그 워크스페이스에 월 지출 한도를 건다: `platform.claude.com/spending/spend-limits`의 **Workspace limits**에서 워크스페이스를 고르고 **Monthly spend limit** 옆의 **Set limit**(이미 있으면 **Adjust limit**). 값은 $90 이하.
- [ ] 4. 크레딧 **자동 충전(auto-reload)을 끈다.** `platform.claude.com/spending/billing`에서 한다. 스위치의 정확한 메뉴 이름은 공식 문서에서 확인하지 못했다. 끄면 잔액이 없을 때 다음 크레딧이 들어올 때까지 AI 요청이 멈추고 추가 결제가 나가지 않는다.
- [ ] 5. 그 워크스페이스에서 운영 전용 키를 새로 만든다(`platform.claude.com/keys/api-keys`의 **Create key**). **Scope는 그 워크스페이스 하나**로 고른다(조직 전체 범위의 키는 요청마다 워크스페이스 헤더가 있어야 해서, 이 사이트에서는 400으로 실패한다). 서버 환경변수에만 넣고, 개발·측정용 키를 다시 쓰지 않는다.
  - 만료는 만들 때 고르며 나중에 바꿀 수 없다. 고른 만료일을 운영 노트에 적고 그 전에 새 키로 바꾼다(만료되면 AI 요청이 401로 실패한다). 만료를 두지 않는 선택지(**Never**)도 있으나 키가 새면 직접 폐기할 때까지 쓸 수 있다.

## 12. 자원 (로컬 측정, 2026-12-28)
Apple Silicon(arm64) 맥의 Docker Desktop에서 잰 값이다. **amd64 서버와 이미지 크기·속도·메모리가 다를 수 있고 서버에서는 미확인이다.**

| 항목 | 값 |
|---|---|
| 이미지(`docker images`) | app 472MB, worker 2.38GB, migrate(빌드 단계) 2.5GB, postgres 692MB, caddy 88MB |
| 빌드 캐시(`docker system df`, 빌드 몇 번 뒤) | 약 7GB. 디스크가 차면 `docker builder prune` |
| 2 vCPU·4GB(스왑 없음) 빌더에서 처음 `docker compose build` | 267초, 최대 약 3.1GB(2초 간격 `docker stats`), OOM 없음 |
| 기동 직후 메모리 | app 54MB, caddy 14MB, db 43MB, worker 141MB |
| docx·xlsx 변환을 포함한 최대(cgroup `memory.peak`, 파일 캐시 포함) | app 204MB, caddy 40MB, db 93MB, worker 546MB(상한 1.5GB). 작은 예시 파일 기준이라 큰 문서는 더 쓴다 |

위 표의 worker 값은 LibreOffice가 worker 안에 있을 때의 것이다. converter로 나눈 뒤(ADR 0032)는 CI(amd64)에서 쟀다: 이미지 worker 1.13GB·converter 765MB, 대기 중 worker 130MiB·converter 29MiB, 44MiB docx 변환 최대 converter 266MiB(상한 1.5GB)·worker 275MiB(상한 512MiB). 서버에서는 **미확인**이다.

4GB 서버에서 직접 빌드: 빈 서버의 첫 빌드는 위 조건에서 성공했다. **서비스가 떠 있는 상태의 업데이트 빌드는 재지 않았다.** 빌드 최대(약 3.1GB)에 실행 중인 컨테이너(위 값)와 OS를 더하면 4GB에 거의 차므로, 서버에 스왑 2GB를 두고 수업이 없는 시간에 빌드한다.

## 13. 장애가 났을 때: Caddy 오류 로그 (이슈 204)
"아까 3교시에 왜 안 됐나"는 Caddy 로그에서 찾는다. 앱이 멈춰 있었거나(502) 본문이 너무 큰(413) 요청은 `http.log.error` 줄로, 응답 도중 끊긴 요청은 `http.handlers.reverse_proxy`의 `warn` "aborting with incomplete response" 줄로 남는다.
```
docker compose logs caddy | grep -E 'http.log.error|incomplete response'
docker compose logs --since 2027-03-02T10:00:00 --until 2027-03-02T11:00:00 caddy | grep -E 'http.log.error|incomplete response'
```
- `status`가 상태 코드(끊긴 줄에는 없다), `msg`가 원인, `err_id`가 오류 하나를 가리키는 값(`http.log.error` 줄), `ts`가 시각(Unix 초)이다. 요청 주소의 문항·그림·학생·엔트리·첨부·스레드 id와 파일 이름은 `-`로 가려져 있고 요청 헤더는 남지 않는다(ADR 0029).
- 로그는 서비스마다 20MB 10개까지 남고 오래된 것부터 지워진다(`docker-compose.yml`의 `logging`).
- 앱 쪽 원인은 같은 시각의 `docker compose logs app`에서 본다.
- 컨테이너를 새로 만들면(`--force-recreate`, `down`) 그 전 로그는 사라진다. 원인을 보기 전에는 다시 만들지 않는다.
- 자동 알림은 없다. 외부 감시 서비스를 둘지는 서버를 준비할 때 정한다.

## 14. 학생 개인 삭제 요청 (ADR 0028)
교사가 화면에서 처리한다. 명단에서 ① 학생이 원하면 먼저 '내 작성 자료 내려받기'를 안내하고 ② 비활성화한 뒤 ③ '삭제'에서 건수를 보고 "번호 이름"을 입력한다. 되돌릴 수 없다.
- **운영 노트**(서버와 백업 밖): 삭제가 끝나면 화면과 owner 알림에 학생 uuid와 날짜가 나온다. 노트에는 **그 둘만** 적는다(이름·번호·강좌·담당 교사는 적지 않는다). 삭제 전에 만든 백업이 서버(`backups/`와 그 아래의 `before-update-*`·`before-restore`)와 서버 밖 저장소 모두에서 **실제로 사라진 것을 보고** 그 줄을 지운다(날짜 계산만으로 지우지 않는다. 버전 보존을 쓰면 이전 버전까지 본다).
- **남는 것**: 지운 자료는 그동안의 암호화 백업(서버 DB 30개·파일 7개, 서버 밖은 30일(안내에 적은 값), 4절 7번의 수명 규칙)에만 남는다. 교사가 이미 받은 xlsx·zip과 AI 제공자에게 보낸 질문은 지워지지 않는다. 파일은 보통 바로 지워지고, 실패하면 자동으로 다시 지우며 하루 남짓 걸릴 수 있다. 컨테이너 로그는 지우지 못하며 크기 제한(서비스마다 20MB 10개)으로 밀려난다.
- **스크립트 실행**: app 이미지에는 `scripts`와 `tsx`가 없으므로 일회성 `migrate` 서비스로 돌린다. 이 서비스는 `.env` 전체를 받고 파일 볼륨(`/data/files`)을 마운트해 사진 파일까지 지운다. 항상 `--build`를 붙인다. 로컬 연습(2026-12-30)에서 이 서비스로 돌렸다(같은 uuid를 두 번: `지움 1`, 이어서 `없음 1`).
  - DB 계정은 `.env`의 `DATABASE_URL`(소유자 계정)이다. app·worker는 각자의 계정을 쓴다(ADR 0030). 행 삭제·수정만 하고 스키마는 바꾸지 않는다.
  ```
  docker compose run --rm --build migrate node --import tsx scripts/reapply-erasures.ts <학생 uuid>...
  ```
- **복구 뒤 재적용**: 5절의 순서(복원 → 마이그레이션 → 재적용 → 앱 열기)를 따른다. 운영 노트의 uuid를 모두 넘긴다. 없는 학생은 건너뛰므로 여러 번 돌려도 같다. 끝에 "지움 n, 없음 m"이 나오고, 없는 uuid는 따로 알린다(이미 지워졌으면 정상, 종료 코드 0). `restore.sh`가 끝에 이 절차를 알린다.
- **첫 삭제**(화면에서 할 수 없을 때, 예: 담당 교사 계정이 비활성): 위 명령의 끝을 `scripts/reapply-erasures.ts --first <학생 uuid>`로 바꿔 터미널에서 돌린다. 건수를 보고 "번호 이름"을 입력하면 지우고 uuid와 날짜를 출력한다. 그 값을 노트에 적는다. uuid는 `docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`에서 `students`를 `courses`·`teachers`와 이어 담당 교사 이메일·강좌·번호로 찾는다(조회한 이름 등은 노트에 옮기지 않는다. 같은 사람이 여러 강좌에 있으면 강좌마다 찾는다).

## 15. 월간 점검 (30분)
매달 한 번, 관리 교사와 서버 담당자가 한다. 결과는 운영 노트에 날짜와 정상/이상만 적는다(학생 이름·대화 내용은 옮기지 않는다). 2주마다 하는 백업 점검(4절)은 따로 계속한다.

터미널 명령은 서버의 저장소 폴더에서 실행한다.

- [ ] **[서버 담당자] 백업(5분)**: `ls -t backups/*.age | head -4`가 오늘 또는 어제 날짜다. 외부 저장소에도 같은 날짜가 있다. `grep -E '완료|오류|실패|경고' "$HOME/classroom-backup.log" | tail -n 40`에서 지난 점검 뒤의 `완료 (날짜)` 줄들 사이에 오류·실패·경고가 없고, 마지막 줄이 오늘이나 어제의 `완료`다. 따로 받은 `before-*` 폴더가 남아 있지 않다(4절).
- [ ] **[서버 담당자] 디스크와 서비스(5분)**: `df -h /`의 사용률이 85% 미만이다(넘으면 `docker system df` 뒤 `docker builder prune`). `docker compose ps`에 다섯 서비스가 `Up`이다. 아래 조회에서 지난 점검 뒤 새로 생긴 줄이 없다(출력에 파일 이름이 나오니 화면을 공유하거나 이슈에 붙이지 않는다). `/api/health`가 정상이어도 이 항목은 건너뛰지 않는다.
  ```
  docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "select original_name, status, created_at from file_blobs where status in ('\''queued'\'','\''failed'\'') order by created_at"'
  ```
- [ ] **[각 교사] 로그인 경고(3분)**: 알림(동시 로그인, 「이 기기 기억」 도용 의심)과 「감사 기록」의 모르는 로그인을 본다(매뉴얼 4-6, 5절).
- [ ] **[관리 교사] 잠김 확인(2분)**: 「감사 기록」의 「학교 전체」에서 로그인·비밀번호 바꾸기 잠김을 본다(일반 교사에게는 잠김 기록이 보이지 않는다).
- [ ] **[관리 교사] AI 비용(5분)**: 「학교 전체 AI」의 이번 달 사용액이 Console의 `platform.claude.com/spending/cost`와 크게 다르지 않다. 지출 한도가 그대로이고 자동 충전이 꺼져 있다(11절).
- [ ] **[각 교사] AI 대화 표본 모두 20개(7분)**: **자기 강좌**의 「AI」→「질문 기록」→「대화 보기」에서 나누어 본다(남의 강좌는 관리 교사도 볼 수 없다). 정답을 그대로 알려 준 답, 부적절한 말, 학생이 적은 개인정보가 있는지 본다.
- [ ] **[서버 담당자] 업데이트(3분)**: 서버의 보안 업데이트와 재부팅 필요 여부(`apt list --upgradable`, `/var/run/reboot-required`), 저장소의 새 변경(`git fetch && git log --oneline HEAD..origin/master`)을 본다. 올릴 것이 있으면 수업 없는 시간을 정해 8절대로 한다.
