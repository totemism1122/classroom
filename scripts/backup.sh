#!/usr/bin/env bash
# 암호화 백업: DB(pg_dump)와 업로드 파일 볼륨(tar)을 age로 암호화해 날짜가 붙은 파일로 저장한다.
# 평문 덤프는 디스크에 쓰지 않는다. 덤프 -> 암호화는 파이프로만 이어지고, 결과는 .partial 임시 이름으로 쓴 뒤 끝까지 성공해야 최종 이름이 된다.
# 파이프 중간 단계가 실패하면 임시 파일을 지우고 0이 아닌 종료 코드로 끝난다.
#
# 환경변수 (모두 선택. BACKUP_AGE_RECIPIENT만 필수이며 없으면 .env에서 읽는다)
#   BACKUP_AGE_RECIPIENT  age 공개키(age1...). 운영 서버에는 공개키만 둔다. 비밀키는 서버에 두지 않는다.
#   BACKUP_DIR            출력 폴더 (기본 <저장소>/backups)
#   BACKUP_KEEP           종류(db, files)별 보관 개수 (기본 30. 매일 1회 실행이면 30일치. 기획서 탭 4)
#   BACKUP_MODE           docker(기본: docker compose exec/run) | local(호스트의 pg_dump·tar, 시험용)
#   local 모드 전용
#   BACKUP_DATABASE_URL   pg_dump가 접속할 주소 (필수)
#   BACKUP_FILES_DIR      파일 볼륨 폴더 (없으면 파일 백업을 건너뛴다)
set -euo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT_DIR"

BACKUP_MODE=${BACKUP_MODE:-docker}
BACKUP_DIR=${BACKUP_DIR:-$ROOT_DIR/backups}
BACKUP_KEEP=${BACKUP_KEEP:-30}

log() { printf '[backup] %s\n' "$*" >&2; }
die() { log "오류: $*"; exit 1; }

# 서버 시각 기준 Asia/Seoul 날짜. 최종 파일 이름의 정렬 순서가 곧 시간 순서다.
STAMP=$(TZ=Asia/Seoul date +%Y%m%d-%H%M%S)

if [ -z "${BACKUP_AGE_RECIPIENT:-}" ] && [ -f "$ROOT_DIR/.env" ]; then
  # .env를 source하지 않는다(값에 특수문자가 있을 수 있다). 해당 줄만 읽는다.
  BACKUP_AGE_RECIPIENT=$(sed -n 's/^BACKUP_AGE_RECIPIENT=//p' "$ROOT_DIR/.env" | tail -n 1 | tr -d '\r"'"'")
fi
[ -n "${BACKUP_AGE_RECIPIENT:-}" ] || die "BACKUP_AGE_RECIPIENT가 없습니다 (환경변수 또는 .env)."
# 옵션처럼 보이는 값이 age 인자로 들어가는 것을 막는다.
[[ "$BACKUP_AGE_RECIPIENT" =~ ^age1[a-z0-9]+$ ]] || die "BACKUP_AGE_RECIPIENT는 age1...으로 시작하는 공개키여야 합니다."
[[ "$BACKUP_KEEP" =~ ^[1-9][0-9]*$ ]] || die "BACKUP_KEEP은 1 이상의 정수여야 합니다: $BACKUP_KEEP"

case "$BACKUP_MODE" in
  docker)
    # 컨테이너 안에는 env_file(.env)의 POSTGRES_USER·POSTGRES_DB가 이미 있다. 호스트 쪽에 비밀을 꺼내지 않는다.
    dump_db() { docker compose exec -T db sh -c 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc'; }
    dump_files() { docker compose run --rm -T --no-deps app tar -C /data/files -cf - .; }
    HAVE_FILES=1
    ;;
  local)
    [ -n "${BACKUP_DATABASE_URL:-}" ] || die "local 모드에는 BACKUP_DATABASE_URL이 필요합니다."
    dump_db() { pg_dump -Fc --dbname "$BACKUP_DATABASE_URL"; }
    dump_files() { tar -C "$BACKUP_FILES_DIR" -cf - .; }
    HAVE_FILES=0
    if [ -n "${BACKUP_FILES_DIR:-}" ]; then
      [ -d "$BACKUP_FILES_DIR" ] || die "BACKUP_FILES_DIR가 폴더가 아닙니다: $BACKUP_FILES_DIR"
      HAVE_FILES=1
    fi
    ;;
  *) die "BACKUP_MODE는 docker 또는 local이어야 합니다: $BACKUP_MODE" ;;
esac

# 백업 파일은 소유자만 읽게 한다.
umask 077
mkdir -p "$BACKUP_DIR"

PARTIAL=""
cleanup() {
  local rc=$?
  if [ -n "$PARTIAL" ]; then rm -f -- "$PARTIAL"; fi
  exit "$rc"
}
trap cleanup EXIT

# encrypt_to <최종 경로> <평문을 stdout으로 내는 명령...>
encrypt_to() {
  local final=$1
  shift
  [ ! -e "$final" ] || die "이미 있는 파일입니다: $final"
  PARTIAL="$final.partial.$$"
  # pipefail 때문에 앞 명령(pg_dump, tar)이나 age가 하나라도 실패하면 이 조건이 거짓이 된다.
  if ! "$@" | age -r "$BACKUP_AGE_RECIPIENT" -o "$PARTIAL"; then
    die "백업 실패: $(basename "$final") (임시 파일은 지웁니다)"
  fi
  [ -s "$PARTIAL" ] || die "백업 파일이 비어 있습니다: $(basename "$final")"
  mv -- "$PARTIAL" "$final"
  PARTIAL=""
  log "저장: $final"
}

# prune <glob 패턴>: 파일 이름이 시간 순이므로 오래된 것부터 BACKUP_KEEP개를 넘는 만큼 지운다.
prune() {
  local -a all
  shopt -s nullglob
  # shellcheck disable=SC2206
  all=("$BACKUP_DIR"/$1)
  shopt -u nullglob
  local excess=$((${#all[@]} - BACKUP_KEEP)) i
  for ((i = 0; i < excess; i++)); do
    rm -f -- "${all[$i]}"
    log "오래된 백업 삭제: $(basename "${all[$i]}")"
  done
}

encrypt_to "$BACKUP_DIR/db-$STAMP.dump.age" dump_db
if [ "$HAVE_FILES" = 1 ]; then
  encrypt_to "$BACKUP_DIR/files-$STAMP.tar.age" dump_files
else
  log "BACKUP_FILES_DIR가 없어 파일 볼륨 백업을 건너뜁니다."
fi

# 정리는 새 백업이 모두 성공한 뒤에만 한다. 실패한 날에 오래된 백업까지 잃지 않기 위해서다.
prune 'db-????????-??????.dump.age'
if [ "$HAVE_FILES" = 1 ]; then prune 'files-????????-??????.tar.age'; fi
log "완료 ($STAMP)"
