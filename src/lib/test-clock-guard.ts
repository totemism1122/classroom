import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { parse as parsePgUrl } from "pg-connection-string";

// E2E 시험용 서버 시계의 가드(ADR 0025 4절). 서버 전용이며 src/lib/test-clock-install.ts(기동 훅이 동적으로 불러 온다)만 쓴다.
// 판정은 전부 닫힌 쪽이다: 파싱이 안 되거나 확신이 없으면 거부한다. 순수 함수는 환경을 인자로 받아 시험한다.

export const TEST_DB_NAME = "classroom_test";
const LOOPBACK_URL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOOPBACK_BIND = new Set(["127.0.0.1", "localhost", "::1"]);
const LOOPBACK_ADDR = new Set(["127.0.0.1", "::1"]);
// DB URL 쿼리는 허용 목록이다. host·hostaddr·port·service·options 등 접속 대상을 바꾸는 키는 전부 거부된다.
const ALLOWED_QUERY = new Set(["schema"]);
const RUN_DIR_PREFIX = "classroom-e2e-";

export type Verdict = { ok: true } | { ok: false; reason: string };
const ok: Verdict = { ok: true };
const no = (reason: string): Verdict => ({ ok: false, reason });

/** DATABASE_URL: WHATWG URL의 hostname이 loopback과 정확히 같고, 쿼리는 허용 목록, pg-connection-string의 해석과 일치, DB 이름이 시험 DB. */
export function checkDatabaseUrl(raw: string | undefined): Verdict {
  if (!raw) return no("DATABASE_URL이 없다");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return no("DATABASE_URL을 URL로 읽을 수 없다");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") return no("DATABASE_URL이 postgres 주소가 아니다");
  if (!LOOPBACK_URL_HOSTS.has(url.hostname)) return no(`DATABASE_URL 호스트가 loopback이 아니다(${url.hostname})`);
  for (const key of url.searchParams.keys()) if (!ALLOWED_QUERY.has(key)) return no(`DATABASE_URL 쿼리 ${key}은(는) 허용되지 않는다`);
  if (decodeURIComponent(url.pathname.slice(1)) !== TEST_DB_NAME) return no(`DATABASE_URL의 DB 이름이 ${TEST_DB_NAME}이 아니다`);
  let parsed: ReturnType<typeof parsePgUrl>;
  try {
    parsed = parsePgUrl(raw);
  } catch {
    return no("pg-connection-string이 DATABASE_URL을 읽지 못한다");
  }
  const urlHost = url.hostname.replace(/^\[|\]$/g, "");
  if (parsed.host !== urlHost) return no(`DATABASE_URL 해석이 둘로 갈린다(${urlHost} / ${parsed.host ?? "없음"})`);
  if (parsed.database !== TEST_DB_NAME) return no("pg-connection-string가 읽은 DB 이름이 시험 DB가 아니다");
  return ok;
}

/** 앱이 받는 주소(HOSTNAME). 비어 있으면(모든 인터페이스) 거부. */
export function checkBindHost(hostname: string | undefined): Verdict {
  if (!hostname) return no("HOSTNAME이 비어 있다(모든 인터페이스에 연다)");
  return LOOPBACK_BIND.has(hostname) ? ok : no(`HOSTNAME이 loopback이 아니다(${hostname})`);
}

/** 운영 표지·플랫폼. 운영 이미지(CLASSROOM_RUNTIME)·SITE_DOMAIN이 있으면 거부하고, win32는 지원하지 않는다. */
export function checkRuntime(env: Record<string, string | undefined>, platform: string = process.platform): Verdict {
  if (platform === "win32") return no("win32에서는 시험 시계를 지원하지 않는다(파일 권한을 확인할 수 없다)");
  if (env.CLASSROOM_RUNTIME) return no(`운영 표지 CLASSROOM_RUNTIME=${env.CLASSROOM_RUNTIME}이(가) 있다`);
  if (env.SITE_DOMAIN) return no("SITE_DOMAIN이 설정돼 있다(운영 설정)");
  return ok;
}

type FileOps = { uid: number | undefined; tmp: string };
const defaultOps = (): FileOps => ({ uid: process.getuid?.(), tmp: realpathSync(tmpdir()) });

/**
 * 시계 파일 경로: realpath와 같은 경로(심볼릭 링크 없음), tmpdir/classroom-e2e-* 아래, 부모 폴더는 프로세스 uid 소유·group/other 권한 없음,
 * 파일이 이미 있으면 일반 파일이고 uid 소유이며 group/other 쓰기 권한 없음.
 */
export function checkClockFile(path: string, ops: FileOps = defaultOps()): Verdict {
  if (ops.uid === undefined) return no("프로세스 uid를 알 수 없다");
  const file = resolve(path);
  if (file !== path) return no("시계 파일 경로가 정규화된 절대 경로가 아니다");
  const dir = dirname(file);
  try {
    if (realpathSync(dir) !== dir) return no("시계 파일 폴더 경로에 심볼릭 링크가 있다");
    if (!dir.startsWith(`${ops.tmp}${sep}`) || !dir.slice(ops.tmp.length + 1).split(sep)[0].startsWith(RUN_DIR_PREFIX)) {
      return no(`시계 파일이 ${ops.tmp}/${RUN_DIR_PREFIX}* 아래가 아니다`);
    }
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return no("시계 파일 폴더가 폴더가 아니다");
    if (dirStat.uid !== ops.uid) return no("시계 파일 폴더가 이 프로세스 uid의 소유가 아니다");
    if ((dirStat.mode & 0o077) !== 0) return no("시계 파일 폴더에 group/other 권한이 있다");
    let fileStat;
    try {
      fileStat = lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return ok; // 아직 없으면 실제 시각(시험이 만든다)
      throw error;
    }
    if (!fileStat.isFile()) return no("시계 파일이 일반 파일이 아니다(심볼릭 링크 포함)");
    if (fileStat.uid !== ops.uid) return no("시계 파일이 이 프로세스 uid의 소유가 아니다");
    if ((fileStat.mode & 0o022) !== 0) return no("시계 파일에 group/other 쓰기 권한이 있다");
    return ok;
  } catch (error) {
    return no(`시계 파일 경로를 확인하지 못했다(${error instanceof Error ? error.message : String(error)})`);
  }
}

export type Query = (sql: string) => Promise<Record<string, unknown>[]>;

/** 시험 DB 증명: 이름이 classroom_test, 서버 주소가 loopback, 하네스가 만든 표지 행의 토큰이 하네스가 준 토큰과 같다. */
export async function checkTestDatabase(query: Query, token: string | undefined): Promise<Verdict> {
  if (!token) return no("시험 DB 토큰이 없다");
  try {
    const [row] = await query("select current_database() as name, inet_server_addr()::text as addr");
    if (row?.name !== TEST_DB_NAME) return no(`현재 DB 이름이 ${TEST_DB_NAME}이 아니다`);
    const addr = typeof row.addr === "string" ? row.addr.replace(/\/(32|128)$/, "") : null;
    if (addr === null || !LOOPBACK_ADDR.has(addr)) return no(`DB 서버 주소가 loopback이 아니다(${String(row.addr)})`);
    const marks = await query("select token from e2e_clock_marker");
    if (marks.length !== 1 || marks[0].token !== token) return no("DB의 시험 표지 행이 이 실행의 토큰과 다르다");
    return ok;
  } catch (error) {
    return no(`DB 증명 질의가 실패했다(${error instanceof Error ? error.message : String(error)})`);
  }
}
