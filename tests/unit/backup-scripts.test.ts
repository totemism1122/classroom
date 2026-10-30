import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { findBash, posix } from "../support/bash";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// scripts/backup.sh · restore.sh 흐름 검사. age·pg_dump·pg_restore·docker는 가짜 실행 파일로 바꿔 끼우고
// (실제 암호화·복원은 tests/db/backup-restore.test.ts가 CI에서 확인한다) 다음을 본다.
// 실패 시 부분 파일 삭제와 종료 코드, 보관 개수, docker compose exec 형태, 확인 프롬프트, 복호화 실패 시 DB 미접촉.
const root = join(import.meta.dirname, "..", "..");

const bash = findBash();
// Windows의 Git bash는 프로세스 생성이 느려 흐름 검사가 70초 넘게 걸리고 다른 테스트를 지연시킨다. 로컬 Windows에서는
// RUN_SHELL_TESTS=1일 때만 돌린다(Linux·CI는 항상). 문법 검사(bash -n)는 어디서나 돌린다.
const flowBash = process.platform === "win32" && !process.env.RUN_SHELL_TESTS ? undefined : bash;

describe.skipIf(!bash)("셸 스크립트 문법", () => {
  it.each(["scripts/backup.sh", "scripts/restore.sh"])("%s는 bash -n 문법 검사를 통과한다", (script) => {
    const result = spawnSync(bash!, ["-n", script], { cwd: root, encoding: "utf8" });
    expect(result.stderr, script).toBe("");
    expect(result.status, script).toBe(0);
  });
});

describe.skipIf(!flowBash)("backup.sh · restore.sh", { timeout: 60_000 }, () => {
  let work: string;
  let shims: string;
  let dir: string;
  let log: string;
  let out: string;
  const recipient = "age1testrecipient0000";

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "classroom-bk-"));
    shims = join(work, "shims");
    mkdirSync(shims);
    const shim = (name: string, body: string) => {
      writeFileSync(join(shims, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(shims, name), 0o755);
    };
    // 가짜 age: 암호화는 첫 줄에 공개키를 적고, 복호화는 비밀키 파일 내용과 같을 때만 본문을 낸다.
    shim(
      "age",
      `if [ "$1" = "-d" ]; then
  id=$(cat "$3"); file=$4
  [ "$(head -n 1 "$file")" = "FAKE-AGE $id" ] || { echo "age: no identity matched" >&2; exit 1; }
  tail -n +2 "$file"; exit 0
fi
[ "$1" = "-r" ] && [ "$3" = "-o" ] || exit 2
{ echo "FAKE-AGE $2"; cat; } > "$4"`,
    );
    shim(
      "pg_dump",
      `echo "pg_dump $*" >> "$SHIM_LOG"
echo "DUMP-BODY"
[ "\${FAKE_DUMP_FAIL:-0}" = 1 ] && { echo "boom" >&2; exit 3; }; exit 0`,
    );
    shim("pg_restore", `echo "pg_restore $*" >> "$SHIM_LOG"; cat > "$SHIM_OUT"`);
    shim(
      "docker",
      `echo "docker $*" >> "$SHIM_LOG"
case "$*" in
  *pg_dump*) echo "DUMP-BODY" ;;
  *"tar -C /data/files -cf"*) echo "TAR-BODY" ;;
  *) cat > "$SHIM_OUT" ;;
esac`,
    );
  });
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  beforeEach(() => {
    dir = join(work, `run-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir);
    log = join(dir, "shim.log");
    out = join(dir, "shim.out");
    writeFileSync(log, "");
  });

  const run = (script: string, args: string[], env: Record<string, string> = {}, input?: string) =>
    spawnSync(bash!, [script, ...args], {
      cwd: root,
      encoding: "utf8",
      input: input ?? "",
      env: {
        ...process.env,
        PATH: [posix(shims), process.env.PATH ?? ""].join(delimiter),
        BACKUP_AGE_RECIPIENT: recipient,
        SHIM_LOG: posix(log),
        SHIM_OUT: posix(out),
        ...env,
      },
    });
  const backup = (env: Record<string, string> = {}) =>
    run("scripts/backup.sh", [], { BACKUP_MODE: "local", BACKUP_DATABASE_URL: "postgresql://x/y", BACKUP_DIR: posix(join(dir, "bk")), ...env });
  const backups = () => (existsSync(join(dir, "bk")) ? readdirSync(join(dir, "bk")).sort() : []);
  const logged = () => readFileSync(log, "utf8");

  describe("backup.sh", () => {
    it("날짜가 붙은 암호화 파일을 만들고 임시 파일을 남기지 않는다", () => {
      const result = backup();
      expect(result.status, result.stderr).toBe(0);
      const names = backups();
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/^db-\d{8}-\d{6}\.dump\.age$/);
      const body = readFileSync(join(dir, "bk", names[0]), "utf8");
      expect(body).toBe(`FAKE-AGE ${recipient}\nDUMP-BODY\n`);
      expect(logged()).toContain("pg_dump -Fc --dbname postgresql://x/y");
    });

    it("BACKUP_FILES_DIR가 있으면 같은 시각의 files-*.tar.age도 만든다", () => {
      const filesDir = join(dir, "files");
      mkdirSync(filesDir);
      writeFileSync(join(filesDir, "a.txt"), "hello");
      const result = backup({ BACKUP_FILES_DIR: posix(filesDir) });
      expect(result.status, result.stderr).toBe(0);
      const [db, files] = backups();
      expect(db).toMatch(/^db-(\d{8}-\d{6})\.dump\.age$/);
      expect(files).toBe(`files-${/^db-(.*)\.dump\.age$/.exec(db)![1]}.tar.age`);
    });

    it("pg_dump가 실패하면 부분 파일을 지우고 0이 아닌 코드로 끝나며 기존 백업은 건드리지 않는다", () => {
      mkdirSync(join(dir, "bk"));
      writeFileSync(join(dir, "bk", "db-20260101-030000.dump.age"), "old");
      const result = backup({ FAKE_DUMP_FAIL: "1", BACKUP_KEEP: "1" });
      expect(result.status).not.toBe(0);
      expect(backups()).toEqual(["db-20260101-030000.dump.age"]);
    });

    it("보관 개수를 넘는 오래된 백업만 지우고 다른 파일은 그대로 둔다", () => {
      mkdirSync(join(dir, "bk"));
      for (const day of ["01", "02", "03", "04"]) writeFileSync(join(dir, "bk", `db-202601${day}-030000.dump.age`), "old");
      writeFileSync(join(dir, "bk", "notes.txt"), "keep");
      const result = backup({ BACKUP_KEEP: "2" });
      expect(result.status, result.stderr).toBe(0);
      const names = backups();
      expect(names).toHaveLength(3);
      expect(names).toContain("notes.txt");
      expect(names).toContain("db-20260104-030000.dump.age");
      expect(names).not.toContain("db-20260101-030000.dump.age");
      expect(names).not.toContain("db-20260103-030000.dump.age");
    });

    it("BACKUP_KEEP이 정수가 아니거나 공개키 형식이 틀리면 아무것도 만들지 않는다", () => {
      expect(backup({ BACKUP_KEEP: "0" }).status).not.toBe(0);
      expect(backup({ BACKUP_KEEP: "abc" }).status).not.toBe(0);
      expect(backup({ BACKUP_AGE_RECIPIENT: "-i /etc/passwd" }).status).not.toBe(0);
      expect(backups()).toEqual([]);
    });

    it("docker 모드는 db 컨테이너의 pg_dump와 app 컨테이너의 tar를 docker compose exec로 부른다", () => {
      const result = run("scripts/backup.sh", [], { BACKUP_MODE: "docker", BACKUP_DIR: posix(join(dir, "bk")) });
      expect(result.status, result.stderr).toBe(0);
      const calls = logged();
      expect(calls).toMatch(/docker compose exec -T db sh -c exec pg_dump .*-Fc/);
      expect(calls).toContain("docker compose run --rm -T --no-deps app tar -C /data/files -cf - .");
      expect(backups().map((n) => n.split("-")[0])).toEqual(["db", "files"]);
    });
  });

  describe("restore.sh", () => {
    let dump: string;
    let identity: string;
    const restore = (args: string[], env: Record<string, string> = {}) =>
      run("scripts/restore.sh", args, { BACKUP_MODE: "local", RESTORE_DATABASE_URL: "postgresql://x/new", ...env });

    // 백업은 한 번만 만들어 모든 복원 검사가 함께 쓴다(Windows에서 bash 실행이 느리다).
    beforeAll(() => {
      const fixture = join(work, "fixture");
      mkdirSync(fixture);
      writeFileSync(join(fixture, "key.txt"), recipient);
      const made = spawnSync(bash!, ["scripts/backup.sh"], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: [posix(shims), process.env.PATH ?? ""].join(delimiter),
          BACKUP_AGE_RECIPIENT: recipient,
          BACKUP_MODE: "local",
          BACKUP_DATABASE_URL: "postgresql://x/y",
          BACKUP_DIR: posix(join(fixture, "bk")),
          SHIM_LOG: posix(join(fixture, "shim.log")),
        },
      });
      expect(made.status, made.stderr).toBe(0);
      dump = posix(join(fixture, "bk", readdirSync(join(fixture, "bk"))[0]));
      identity = posix(join(fixture, "key.txt"));
    });

    it("--yes로 복호화한 본문을 pg_restore에 넘긴다 (--clean 없이는 객체 삭제 옵션이 없다)", () => {
      const result = restore(["--yes", "--identity", identity, dump]);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(out, "utf8")).toBe("DUMP-BODY\n");
      expect(logged()).toContain("pg_restore --dbname postgresql://x/new --no-owner --no-privileges --single-transaction --exit-on-error");
      expect(logged()).not.toContain("--clean");
    });

    it("--clean은 pg_restore --clean --if-exists로 넘어간다", () => {
      const result = restore(["--yes", "--clean", "--identity", identity, dump]);
      expect(result.status, result.stderr).toBe(0);
      expect(logged()).toContain("--clean --if-exists");
    });

    it("비밀키는 BACKUP_AGE_IDENTITY 환경변수로도 받는다", () => {
      expect(restore(["--yes", dump], { BACKUP_AGE_IDENTITY: identity }).status).toBe(0);
    });

    it("터미널이 아니고 --yes도 없으면 DB를 건드리지 않고 실패한다", () => {
      const result = restore(["--identity", identity, dump]);
      expect(result.status).not.toBe(0);
      expect(logged()).toBe("");
    });

    it("틀린 비밀키면 DB를 건드리기 전에 실패한다", () => {
      const wrong = posix(join(dir, "wrong.txt"));
      writeFileSync(wrong, "age1someoneelse");
      const result = restore(["--yes", "--identity", wrong, dump]);
      expect(result.status).not.toBe(0);
      expect(logged()).toBe("");
    });

    it("비밀키가 없으면 실패한다", () => {
      expect(restore(["--yes", dump], { BACKUP_AGE_IDENTITY: "" }).status).not.toBe(0);
      expect(logged()).toBe("");
    });

    it("--files는 복호화한 tar를 RESTORE_FILES_DIR에 푼다", () => {
      const filesDir = join(dir, "files");
      mkdirSync(filesDir);
      writeFileSync(join(filesDir, "a.txt"), "hello");
      expect(backup({ BACKUP_FILES_DIR: posix(filesDir), BACKUP_DIR: posix(join(dir, "bk2")) }).status).toBe(0);
      const filesBackup = posix(join(dir, "bk2", readdirSync(join(dir, "bk2")).find((n) => n.startsWith("files-"))!));
      const target = join(dir, "restored");
      const result = restore(["--yes", "--identity", identity, "--files", filesBackup, dump], { RESTORE_FILES_DIR: posix(target) });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(target, "a.txt"), "utf8")).toBe("hello");
    });

    it("docker 모드는 db 컨테이너의 pg_restore를 docker compose exec로 부른다", () => {
      const result = restore(["--yes", "--identity", identity, dump], { BACKUP_MODE: "docker" });
      expect(result.status, result.stderr).toBe(0);
      expect(logged()).toMatch(/docker compose exec -T db sh -c exec pg_restore .* sh --no-owner/);
    });
  });
});

// 로컬(Windows 등)에서 bash가 없으면 위 검사를 건너뛰지만, CI에서는 조용히 건너뛰지 않는다.
describe("셸 스크립트 검사 환경", () => {
  it.skipIf(!process.env.CI)("CI에는 bash가 있다", () => {
    expect(bash, "bash를 찾을 수 없습니다").toBeDefined();
  });
});
