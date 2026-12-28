import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkBindHost, checkClockFile, checkDatabaseUrl, checkRuntime, checkTestDatabase, type Query } from "@/lib/test-clock-guard";

// ADR 0025 4절: 시험 시계 가드의 거부 사례 전부. 통과 사례는 하네스가 주는 모양 하나뿐이다.

const GOOD_URL = "postgresql://postgres:password@127.0.0.1:55432/classroom_test";

describe("DATABASE_URL", () => {
  it("하네스가 주는 loopback 주소는 통과한다", () => {
    expect(checkDatabaseUrl(GOOD_URL).ok).toBe(true);
    expect(checkDatabaseUrl("postgresql://postgres:password@localhost:5432/classroom_test").ok).toBe(true);
    expect(checkDatabaseUrl("postgresql://postgres:password@[::1]:5432/classroom_test").ok).toBe(true);
    expect(checkDatabaseUrl(`${GOOD_URL}?schema=public`).ok).toBe(true);
  });

  it.each([
    ["외부 호스트", "postgresql://u:p@db.example.com:5432/classroom_test"],
    ["운영 compose 호스트", "postgresql://u:p@db:5432/classroom_test"],
    ["localhost. (끝 점)", "postgresql://u:p@localhost.:5432/classroom_test"],
    ["127.0.0.2", "postgresql://u:p@127.0.0.2:5432/classroom_test"],
    ["0.0.0.0", "postgresql://u:p@0.0.0.0:5432/classroom_test"],
    ["IPv4-mapped IPv6", "postgresql://u:p@[::ffff:127.0.0.1]:5432/classroom_test"],
    ["다른 IPv6", "postgresql://u:p@[::2]:5432/classroom_test"],
    ["% 인코딩", "postgresql://u:p@127.0.0.1%2e:5432/classroom_test"],
    ["% 인코딩 localhost", "postgresql://u:p@local%68ost:5432/classroom_test"],
    ["?host=", "postgresql://u:p@127.0.0.1:5432/classroom_test?host=db.example.com"],
    ["?hostaddr=", "postgresql://u:p@127.0.0.1:5432/classroom_test?hostaddr=10.0.0.5"],
    ["?host=소켓", "postgresql://u:p@127.0.0.1:5432/classroom_test?host=/var/run/postgresql"],
    ["허용 목록 밖 쿼리", "postgresql://u:p@127.0.0.1:5432/classroom_test?service=prod"],
    ["다중 호스트", "postgresql://u:p@127.0.0.1:5432,db.example.com:5432/classroom_test"],
    ["user@ 혼동", "postgresql://127.0.0.1@db.example.com:5432/classroom_test"],
    ["user@ 혼동(비밀번호 칸)", "postgresql://u:127.0.0.1@db.example.com/classroom_test"],
    ["DB 이름 불일치", "postgresql://u:p@127.0.0.1:5432/classroom"],
    ["DB 이름 없음", "postgresql://u:p@127.0.0.1:5432"],
    ["postgres 주소가 아님", "http://127.0.0.1:5432/classroom_test"],
    ["URL이 아님", "not a url"],
    ["빈 값", ""],
  ])("거부: %s", (_name, url) => {
    expect(checkDatabaseUrl(url).ok, url).toBe(false);
  });

  it("값이 없으면 거부한다", () => {
    expect(checkDatabaseUrl(undefined).ok).toBe(false);
  });
});

describe("HOSTNAME·운영 표지", () => {
  it("loopback만 통과하고 빈 값(전 인터페이스)·0.0.0.0·외부는 거부한다", () => {
    for (const host of ["127.0.0.1", "localhost", "::1"]) expect(checkBindHost(host).ok, host).toBe(true);
    for (const host of [undefined, "", "0.0.0.0", "::", "127.0.0.2", "localhost.", "app.example.com"]) expect(checkBindHost(host).ok, String(host)).toBe(false);
  });

  it("운영 표지·SITE_DOMAIN·win32는 거부한다", () => {
    expect(checkRuntime({}, "darwin").ok).toBe(true);
    expect(checkRuntime({ CLASSROOM_RUNTIME: "production-image" }, "linux").ok).toBe(false);
    expect(checkRuntime({ SITE_DOMAIN: "class.example.kr" }, "linux").ok).toBe(false);
    expect(checkRuntime({}, "win32").ok).toBe(false);
  });
});

describe("시계 파일 경로", () => {
  const tmp = realpathSync(tmpdir());
  const created: string[] = [];
  const runDir = () => {
    const dir = realpathSync(mkdtempSync(join(tmp, "classroom-e2e-")));
    created.push(dir);
    return dir;
  };
  const ops = { uid: process.getuid?.(), tmp };
  afterAll(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
  });

  it("실행 폴더 아래 0700 폴더의 없는 파일·uid 소유 0600 파일은 통과한다", () => {
    const dir = runDir();
    const file = join(dir, "clock.json");
    expect(checkClockFile(file, ops).ok).toBe(true);
    writeFileSync(file, "", { mode: 0o600 });
    expect(checkClockFile(file, ops).ok).toBe(true);
  });

  it("폴더가 0755이면 거부한다", () => {
    const dir = runDir();
    chmodSync(dir, 0o755);
    expect(checkClockFile(join(dir, "clock.json"), ops).ok).toBe(false);
  });

  it("다른 uid 소유이면 거부한다", () => {
    const dir = runDir();
    expect(checkClockFile(join(dir, "clock.json"), { ...ops, uid: (ops.uid ?? 0) + 1 }).ok).toBe(false);
  });

  it("폴더 경로에 symlink가 있으면 거부한다", () => {
    const dir = runDir();
    const real = join(dir, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(dir, "link"));
    expect(checkClockFile(join(dir, "link", "clock.json"), ops).ok).toBe(false);
  });

  it("파일이 symlink이거나 group 쓰기 권한이 있으면 거부한다", () => {
    const dir = runDir();
    const target = join(dir, "target");
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, join(dir, "clock.json"));
    expect(checkClockFile(join(dir, "clock.json"), ops).ok).toBe(false);
    const loose = join(dir, "loose.json");
    writeFileSync(loose, "", { mode: 0o600 });
    chmodSync(loose, 0o620);
    expect(checkClockFile(loose, ops).ok).toBe(false);
  });

  it("tmpdir/classroom-e2e-* 밖이면 거부한다", () => {
    const outside = realpathSync(mkdtempSync(join(tmp, "other-")));
    created.push(outside);
    expect(checkClockFile(join(outside, "clock.json"), ops).ok).toBe(false);
    expect(checkClockFile("/etc/clock.json", ops).ok).toBe(false);
    expect(checkClockFile("relative/clock.json", ops).ok).toBe(false);
  });
});

describe("시험 DB 증명", () => {
  const TOKEN = "run-token";
  const answer =
    (rows: { name: string; addr: string | null; marks: { token: string }[] }): Query =>
    async (sql) =>
      sql.includes("current_database") ? [{ name: rows.name, addr: rows.addr }] : rows.marks;

  it("이름·loopback 주소·표지 토큰이 모두 맞으면 통과한다", async () => {
    expect((await checkTestDatabase(answer({ name: "classroom_test", addr: "127.0.0.1", marks: [{ token: TOKEN }] }), TOKEN)).ok).toBe(true);
    expect((await checkTestDatabase(answer({ name: "classroom_test", addr: "::1/128", marks: [{ token: TOKEN }] }), TOKEN)).ok).toBe(true);
  });

  it.each([
    ["DB 이름 불일치", { name: "classroom", addr: "127.0.0.1", marks: [{ token: TOKEN }] }],
    ["외부 서버 주소", { name: "classroom_test", addr: "10.0.0.5", marks: [{ token: TOKEN }] }],
    ["소켓 접속(주소 없음)", { name: "classroom_test", addr: null, marks: [{ token: TOKEN }] }],
    ["표지 행 없음", { name: "classroom_test", addr: "127.0.0.1", marks: [] }],
    ["표지 토큰 다름", { name: "classroom_test", addr: "127.0.0.1", marks: [{ token: "other" }] }],
    ["표지 행 둘", { name: "classroom_test", addr: "127.0.0.1", marks: [{ token: TOKEN }, { token: TOKEN }] }],
  ])("거부: %s", async (_name, rows) => {
    expect((await checkTestDatabase(answer(rows), TOKEN)).ok).toBe(false);
  });

  it("토큰이 없거나 질의가 실패(표 없음)하면 거부한다", async () => {
    expect((await checkTestDatabase(answer({ name: "classroom_test", addr: "127.0.0.1", marks: [{ token: TOKEN }] }), undefined)).ok).toBe(false);
    const failing: Query = async (sql) => {
      if (sql.includes("e2e_clock_marker")) throw new Error('relation "e2e_clock_marker" does not exist');
      return [{ name: "classroom_test", addr: "127.0.0.1" }];
    };
    expect((await checkTestDatabase(failing, TOKEN)).ok).toBe(false);
  });
});
