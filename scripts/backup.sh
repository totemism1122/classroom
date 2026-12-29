#!/usr/bin/env bash
# 암호화 백업: DB(pg_dump)와 업로드 파일 볼륨(tar)을 age로 암호화해 날짜가 붙은 파일로 저장하고, 서버 밖으로 복사하는 훅을 부른다.
# 평문 덤프는 디스크에 쓰지 않는다. 덤프 -> 암호화는 파이프로만 이어지고, 결과는 .partial 임시 이름으로 쓴 뒤 끝까지 성공해야 최종 이름이 된다.
# 파이프 중간 단계가 실패하거나 TERM·HUP·INT를 받으면 임시 파일을 지우고 0이 아닌 종료 코드로 끝난다(TERM·HUP=143, INT=130).
#
# 설정은 환경변수 > .env(해당 줄만 읽음) > 기본값 순서로 정한다. cron에는 .env가 없으므로 .env에 두면 편하다.
#   BACKUP_AGE_RECIPIENT  (필수) age 공개키(age1...). 운영 서버에는 공개키만 둔다. 비밀키는 서버에 두지 않는다.
#   BACKUP_OFFSITE_HOOK   서버 밖 복사를 하는 실행 파일의 절대경로. 최종 백업 파일 경로들을 인자로 받는다(.partial은 넘기지 않는다).
#                         훅이 실패하면 이 스크립트도 실패하고 오래된 백업 정리는 하지 않는다. 없으면 경고만 남긴다.
#                         훅 파일과 .env가 그룹·기타 사용자에게 쓰기 가능하면 거부한다(cron 사용자 권한으로 실행되는 파일이므로).
#   BACKUP_DIR            출력 폴더 (기본 <저장소>/backups)
#   BACKUP_KEEP           DB 백업 보관 개수 (기본 30. 매일 1회면 30일치. 기획서 탭 4)
#   BACKUP_KEEP_FILES     파일 볼륨 백업 보관 개수 (기본 7. 파일 백업은 크기가 커서 80GB 디스크에 30벌은 감당이 안 된다)
#   BACKUP_MODE           docker(기본: docker compose exec/run) | local(호스트의 pg_dump·tar, 시험용)
#   local 모드 전용
#   BACKUP_DATABASE_URL   pg_dump가 접속할 주소 (필수)
#   BACKUP_FILES_DIR      파일 볼륨 폴더 (없으면 파일 백업을 건너뛴다)
set -euo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT_DIR"

log() { printf '[backup] %s\n' "$*" >&2; }
die() { log "오류: $*"; exit 1; }

# 이 스크립트가 읽거나 실행하는 파일을 다른 사용자가 고칠 수 있으면 그 사용자가 우리 권한으로 코드를 실행할 수 있다.
reject_writable() {
  # POSIX 형식(-perm -g+w -o -perm -o+w)만 쓴다: GNU 전용 /022는 macOS find가 거부한다. find가 실패하면 통과시키지 않는다(fail-closed).
  local found
  found=$(find "$1" -maxdepth 0 \( -perm -g+w -o -perm -o+w \)) || die "$2의 권한을 확인하지 못했습니다(find 실패): $1"
  if [ -n "$found" ]; then
    die "$2이(가) 그룹 또는 다른 사용자에게 쓰기 가능합니다: $1 (chmod go-w 로 고치세요)"
  fi
}
if [ -f "$ROOT_DIR/.env" ]; then reject_writable "$ROOT_DIR/.env" ".env"; fi

# .env는 source하지 않는다(값에 특수문자가 있을 수 있다). 해당 줄만 읽는다.
dotenv_get() {
  [ -f "$ROOT_DIR/.env" ] || return 0
  sed -n "s/^$1=//p" "$ROOT_DIR/.env" | tail -n 1 | tr -d '\r"'"'"
}
# conf <이름> [기본값]: 환경변수(빈 값이어도 지정된 것) > .env > 기본값
conf() {
  local name=$1 default=${2-} value
  if [ -n "${!name+x}" ]; then printf '%s' "${!name}"; return 0; fi
  value=$(dotenv_get "$name")
  printf '%s' "${value:-$default}"
}

BACKUP_MODE=${BACKUP_MODE:-docker}
BACKUP_DIR=$(conf BACKUP_DIR "$ROOT_DIR/backups")
BACKUP_KEEP=$(conf BACKUP_KEEP 30)
BACKUP_KEEP_FILES=$(conf BACKUP_KEEP_FILES 7)
BACKUP_AGE_RECIPIENT=$(conf BACKUP_AGE_RECIPIENT)
BACKUP_OFFSITE_HOOK=$(conf BACKUP_OFFSITE_HOOK)

# 서버 시각 기준 Asia/Seoul 날짜. 최종 파일 이름의 정렬 순서가 곧 시간 순서다.
STAMP=$(TZ=Asia/Seoul date +%Y%m%d-%H%M%S)

[ -n "$BACKUP_AGE_RECIPIENT" ] || die "BACKUP_AGE_RECIPIENT가 없습니다 (환경변수 또는 .env)."
# 옵션처럼 보이는 값이 age 인자로 들어가는 것을 막는다.
[[ "$BACKUP_AGE_RECIPIENT" =~ ^age1[a-z0-9]+$ ]] || die "BACKUP_AGE_RECIPIENT는 age1...으로 시작하는 공개키여야 합니다."
[[ "$BACKUP_KEEP" =~ ^[1-9][0-9]*$ ]] || die "BACKUP_KEEP은 1 이상의 정수여야 합니다: $BACKUP_KEEP"
[[ "$BACKUP_KEEP_FILES" =~ ^[1-9][0-9]*$ ]] || die "BACKUP_KEEP_FILES는 1 이상의 정수여야 합니다: $BACKUP_KEEP_FILES"
# 훅이 잘못돼 있으면 백업을 다 만든 뒤가 아니라 시작 전에 알린다.
# 절대경로만 받는다: 상대 이름이면 검사하는 파일과 PATH에서 찾아 실행하는 파일이 달라질 수 있다.
if [ -n "$BACKUP_OFFSITE_HOOK" ]; then
  [[ "$BACKUP_OFFSITE_HOOK" =~ ^/ ]] || die "BACKUP_OFFSITE_HOOK는 절대경로여야 합니다: $BACKUP_OFFSITE_HOOK"
  { [ -f "$BACKUP_OFFSITE_HOOK" ] && [ -x "$BACKUP_OFFSITE_HOOK" ]; } || die "BACKUP_OFFSITE_HOOK가 실행 가능한 파일이 아닙니다: $BACKUP_OFFSITE_HOOK"
  reject_writable "$BACKUP_OFFSITE_HOOK" "BACKUP_OFFSITE_HOOK 파일"
fi

# pg-boss 큐 스키마는 담지 않는다. 날짜별 파티션 표가 있으면 pg_restore --clean이 "cannot drop inherited constraint"로 실패한다.
# 큐는 없어도 된다: 복원 뒤 migrate가 스키마를 만들고 worker가 시작할 때 예약을 다시 만들며, 대기 중인 변환은 주기 정리가 다시 넣는다.
# 다만 올린 지 24시간이 지난 변환 대기 파일은 failed가 되니 다시 올린다.
case "$BACKUP_MODE" in
  docker)
    # 컨테이너 안에는 compose environment로 넘긴 POSTGRES_USER·POSTGRES_DB가 이미 있다. 호스트 쪽에 비밀을 꺼내지 않는다.
    dump_db() { docker compose exec -T db sh -c 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --exclude-schema=pgboss'; }
    dump_files() { docker compose run --rm -T --no-deps app tar -C /data/files -cf - .; }
    HAVE_FILES=1
    ;;
  local)
    [ -n "${BACKUP_DATABASE_URL:-}" ] || die "local 모드에는 BACKUP_DATABASE_URL이 필요합니다."
    dump_db() { pg_dump -Fc --exclude-schema=pgboss --dbname "$BACKUP_DATABASE_URL"; }
    dump_files() { tar -C "$BACKUP_FILES_DIR" -cf - .; }
    HAVE_FILES=0
    if [ -n "${BACKUP_FILES_DIR:-}" ]; then
      [ -d "$BACKUP_FILES_DIR" ] || die "BACKUP_FILES_DIR가 폴더가 아닙니다: $BACKUP_FILES_DIR"
      HAVE_FILES=1
    fi
    ;;
  *) die "BACKUP_MODE는 docker 또는 local이어야 합니다: $BACKUP_MODE" ;;
esac

# pg_dump -Fc 출력은 PGDMP로 시작한다. 오류 메시지나 빈 출력이 암호화되어 "성공한 백업"이 되는 것을 막는다.
# (age는 빈 입력에도 헤더를 쓰므로 암호문 크기로는 알 수 없다.) 앞 5바이트만 읽고 나머지는 그대로 흘려보낸다.
require_pgdmp() {
  local magic
  magic=$(dd bs=1 count=5 2>/dev/null) || true
  [ "$magic" = "PGDMP" ] || { log "오류: pg_dump 출력이 PGDMP로 시작하지 않습니다."; return 1; }
  printf 'PGDMP'
  cat
}
dump_db_checked() { dump_db | require_pgdmp; }

# 백업 파일은 소유자만 읽게 한다.
umask 077
mkdir -p "$BACKUP_DIR"

# 파이프라인을 별도 프로세스 그룹(set -m)의 백그라운드 작업으로 돌리고 wait한다. 포그라운드 명령을 기다리는 동안에는
# bash가 신호 트랩을 미루므로, wait로 기다려야 신호를 받는 즉시 파이프라인 전체(pg_dump·age)를 끝내고 정리할 수 있다.
set -m
PARTIAL=""
BG_PID=""
FINALS=()
cleanup() {
  local rc=$?
  if [ -n "$PARTIAL" ]; then rm -f -- "$PARTIAL"; fi
  exit "$rc"
}
on_signal() {
  local code=$1
  trap '' TERM HUP INT
  if [ -n "$BG_PID" ]; then
    kill -TERM -- "-$BG_PID" 2>/dev/null || true
    wait "$BG_PID" 2>/dev/null || true
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'on_signal 143' TERM HUP
trap 'on_signal 130' INT

# encrypt_to <최종 경로> <평문을 stdout으로 내는 명령...>
encrypt_to() {
  local final=$1 rc=0
  shift
  [ ! -e "$final" ] || die "이미 있는 파일입니다: $final"
  PARTIAL="$final.partial.$$"
  # pipefail 때문에 앞 명령(pg_dump, tar)이나 age가 하나라도 실패하면 서브셸이 실패한다.
  # set -m 아래의 백그라운드 작업은 stdin이 자동으로 /dev/null이 되지 않는다. 터미널(ssh -t)에서 실행하면 docker compose exec/run -T가
  # tty를 읽다가 SIGTTIN으로 멈추므로 stdin을 /dev/null로 고정한다(덤프 입력은 앞 명령의 출력이라 stdin이 필요 없다).
  ("$@" | age -r "$BACKUP_AGE_RECIPIENT" -o "$PARTIAL") < /dev/null &
  BG_PID=$!
  wait "$BG_PID" || rc=$?
  BG_PID=""
  [ "$rc" = 0 ] || die "백업 실패(종료 코드 $rc): $(basename "$final") (임시 파일은 지웁니다)"
  mv -- "$PARTIAL" "$final"
  PARTIAL=""
  FINALS+=("$final")
  log "저장: $final"
}

# prune <glob 패턴> <보관 개수>: 파일 이름이 시간 순이므로 오래된 것부터 보관 개수를 넘는 만큼 지운다.
prune() {
  local -a all
  shopt -s nullglob
  # shellcheck disable=SC2206
  all=("$BACKUP_DIR"/$1)
  shopt -u nullglob
  local excess=$((${#all[@]} - $2)) i
  for ((i = 0; i < excess; i++)); do
    rm -f -- "${all[$i]}"
    log "오래된 백업 삭제: $(basename "${all[$i]}")"
  done
}

encrypt_to "$BACKUP_DIR/db-$STAMP.dump.age" dump_db_checked
if [ "$HAVE_FILES" = 1 ]; then
  encrypt_to "$BACKUP_DIR/files-$STAMP.tar.age" dump_files
else
  log "BACKUP_FILES_DIR가 없어 파일 볼륨 백업을 건너뜁니다."
fi

# 서버 밖 복사: 최종 파일이 모두 만들어진 직후, 정리보다 먼저. 실패하면 오래된 백업을 지우지 않고 실패로 끝난다.
if [ -n "$BACKUP_OFFSITE_HOOK" ]; then
  log "서버 밖 복사 훅 실행: $BACKUP_OFFSITE_HOOK"
  "$BACKUP_OFFSITE_HOOK" "${FINALS[@]}" || die "서버 밖 복사 훅 실패(종료 코드 $?). 오래된 백업은 정리하지 않습니다."
else
  log "경고: BACKUP_OFFSITE_HOOK가 없어 백업이 이 서버에만 있습니다. 서버 디스크가 망가지면 함께 사라집니다."
fi

# 정리는 새 백업과 훅이 모두 성공한 뒤에만 한다. 실패한 날에 오래된 백업까지 잃지 않기 위해서다.
prune 'db-????????-??????.dump.age' "$BACKUP_KEEP"
if [ "$HAVE_FILES" = 1 ]; then prune 'files-????????-??????.tar.age' "$BACKUP_KEEP_FILES"; fi
log "완료 ($STAMP)"
