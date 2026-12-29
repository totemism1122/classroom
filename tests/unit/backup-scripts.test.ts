import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { findBash, msys, posix } from "../support/bash";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// scripts/backup.sh · restore.sh 흐름 검사. age·pg_dump·pg_restore·docker는 가짜 실행 파일로 바꿔 끼우고
// (실제 암호화·복원은 tests/db/backup-restore.test.ts가 CI에서 확인한다) 다음을 본다.
// 실패 시 부분 파일 삭제와 종료 코드, 보관 개수, docker compose exec 형태, 확인 프롬프트, 복호화 실패 시 DB 미접촉.
const root = join(import.meta.dirname, "..", "..");

// pty에서 명령(argv[2:])을 돌려 "입력: " 프롬프트에 argv[1]을 답하고, 출력을 내보낸 뒤 같은 종료 코드로 끝난다.
const PTY_ANSWER = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
out, sent = b"", False
while True:
    try:
        chunk = os.read(fd, 1024)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    if not sent and "입력: ".encode() in out:
        os.write(fd, (sys.argv[1] + "\\n").encode())
        sent = True
sys.stdout.buffer.write(out)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;

const bash = findBash();
// Windows의 Git bash는 프로세스 생성이 느려 흐름 검사가 70초 넘게 걸리고 다른 테스트를 지연시킨다. 로컬 Windows에서는
// RUN_SHELL_TESTS=1일 때만 돌린다(Linux·CI는 항상). 문법 검사(bash -n)는 어디서나 돌린다.
// tty를 붙이는 시험에는 util-linux의 script가 필요하다(Windows에는 없다).
const hasScript = process.platform !== "win32" && spawnSync("script", ["--version"]).status === 0;
const flowBash =process.platform === "win32" && !process.env.RUN_SHELL_TESTS ? undefined : bash;

// cron이 ./scripts/backup.sh로 부르므로 git이 실행 비트(100755)를 가지고 있어야 한다. Windows에서는 파일 시스템으로 알 수 없어 인덱스를 본다.
describe("셸 스크립트 실행 권한", { timeout: 30_000 }, () => {
  it.each(["scripts/backup.sh", "scripts/restore.sh"])("%s는 git 모드가 100755다", (script) => {
    const entry = spawnSync("git", ["ls-files", "-s", "--", script], { cwd: root, encoding: "utf8" }).stdout;
    expect(entry.split(" ")[0], `git ls-files -s ${script}: ${entry}`).toBe("100755");
  });
});

describe.skipIf(!bash)("셸 스크립트 문법", { timeout: 30_000 }, () => {
  it.each(["scripts/backup.sh", "scripts/restore.sh"])("%s는 bash -n 문법 검사를 통과한다", (script) => {
    const result = spawnSync(bash!, ["-n", script], { cwd: root, encoding: "utf8" });
    expect(result.stderr, script).toBe("");
    expect(result.status, script).toBe(0);
  });
});

describe.skipIf(!flowBash)("backup.sh · restore.sh", { timeout: 60_000 }, () => {
  let work: string;
  let shims: string;
  // 스크립트는 자기 위치의 부모(ROOT_DIR)에서 .env를 읽는다. 개발 PC의 .env가 시험에 섞이지 않도록
  // 흐름 검사는 스크립트만 복사한 임시 루트(.env 없음)에서 돌린다.
  let scriptRoot: string;
  const copyScripts = (dest: string) => {
    mkdirSync(join(dest, "scripts"), { recursive: true });
    for (const name of ["backup.sh", "restore.sh"]) copyFileSync(join(root, "scripts", name), join(dest, "scripts", name));
  };
  let dir: string;
  let log: string;
  let out: string;
  const recipient = "age1testrecipient0000";

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "classroom-bk-"));
    scriptRoot = join(work, "root");
    copyScripts(scriptRoot);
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
if [ "\${FAKE_DUMP_GARBAGE:-0}" = 1 ]; then echo "pg_dump: error: oops"; exit 0; fi
echo "PGDMP-BODY"
if [ "\${FAKE_DUMP_SLEEP:-0}" = 1 ]; then exec sleep 30; fi
if [ "\${FAKE_DUMP_FAIL:-0}" = 1 ]; then echo "boom" >&2; exit 3; fi`,
    );
    // `pg_restore -a -t _prisma_migrations -f -`는 덤프에 든 적용 목록을, psql은 대상 DB의 목록을 낸다(FAKE_DUMP_MIGRATIONS·FAKE_DB_MIGRATIONS).
    shim(
      "pg_restore",
      `echo "pg_restore $*" >> "$SHIM_LOG"
case "$*" in
  *"-t _prisma_migrations"*)
    cat > /dev/null
    [ "\${FAKE_DUMP_NO_HEADER:-0}" = 1 ] && exit 0
    printf 'COPY public._prisma_migrations (id, checksum, finished_at, migration_name, logs, rolled_back_at) FROM stdin;\\n'
    for m in \${FAKE_DUMP_MIGRATIONS-m1}; do printf 'i\\tc\\t2026-01-01\\t%s\\t\\\\N\\t\\\\N\\n' "$m"; done
    printf '\\\\.\\n' ;;
  *) cat > "$SHIM_OUT" ;;
esac`,
    );
    shim(
      "psql",
      `case "$*" in
  *to_regclass*) echo "\${FAKE_HAS_MIGRATIONS-t}" ;;
  *pg_tables*) echo "\${FAKE_DB_TABLES-0}" ;;
  *) for m in \${FAKE_DB_MIGRATIONS-m1}; do echo "$m"; done ;;
esac`,
    );
    shim(
      "docker",
      `echo "docker $*" >> "$SHIM_LOG"
# 진짜 docker compose exec/run -T는 stdin을 읽는다. stdin이 터미널이면 백그라운드 작업이 SIGTTIN으로 멈추므로 실패시킨다.
if [ -t 0 ]; then echo "docker: stdin is a tty" >&2; exit 9; fi
case "$*" in
  *"ps --status running"*) if [ "\${FAKE_APP_RUNNING:-0}" = 1 ]; then echo abc123; fi ;;
  *"ps db --format"*) echo "\${FAKE_PROJECT:-classroom}" ;;
  *printf*) printf classroom ;;
  *pg_dump*) echo "PGDMP-BODY" ;;
  *"run --rm --build migrate"*) exit "\${FAKE_MIGRATE_RC:-0}" ;;
  *"-t _prisma_migrations"*) cat > /dev/null; printf 'COPY public._prisma_migrations (migration_name, finished_at, rolled_back_at) FROM stdin;\\nm1\\t2026-01-01\\t\\\\N\\n\\\\.\\n' ;;
  *to_regclass*) echo t ;;
  *_prisma_migrations*) echo m1 ;;
  *"tar -C /data/files -cf"*) echo "TAR-BODY" ;;
  *) cat > "$SHIM_OUT" ;;
esac`,
    );
    // 서버 밖 복사 훅 대역: 받은 인자를 기록하고 FAKE_HOOK_RC로 종료한다.
    shim("hook", `echo "hook $*" >> "$SHIM_LOG"; exit "\${FAKE_HOOK_RC:-0}"`);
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
      cwd: scriptRoot,
      encoding: "utf8",
      input: input ?? "",
      env: {
        ...process.env,
        PATH: [posix(shims), process.env.PATH ?? ""].join(delimiter),
        BACKUP_AGE_RECIPIENT: recipient,
        // 셸에 내보낸 BACKUP_OFFSITE_HOOK이 섞이지 않게 훅은 비워 둔다(임시 루트에는 .env가 없다).
        BACKUP_OFFSITE_HOOK: "",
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
      expect(body).toBe(`FAKE-AGE ${recipient}\nPGDMP-BODY\n`);
      expect(logged()).toContain("pg_dump -Fc --exclude-schema=pgboss --dbname postgresql://x/y");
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
      expect(calls).toContain("--exclude-schema=pgboss"); // 큐 표는 담지 않는다: 파티션 표 때문에 --clean 복원이 실패한다(이슈 183)
      expect(calls).toContain("docker compose run --rm -T --no-deps app tar -C /data/files -cf - .");
      expect(backups().map((n) => n.split("-")[0])).toEqual(["db", "files"]);
    });

    // ssh -t 등 터미널에서 직접 실행하는 경로(deploy-checklist 4절 5번). set -m 아래의 백그라운드 파이프라인은 stdin이
    // 자동으로 /dev/null이 되지 않아, tty를 읽는 docker compose exec/run -T가 SIGTTIN으로 멈춘다. util-linux의 script로 tty를 붙인다.
    it.skipIf(!hasScript)("터미널(tty)에서 docker 모드로 실행해도 docker에는 tty가 stdin으로 넘어가지 않는다", () => {
      const result = spawnSync("script", ["-qec", "bash scripts/backup.sh", "/dev/null"], {
        cwd: scriptRoot,
        encoding: "utf8",
        input: "",
        timeout: 30_000,
        env: {
          ...process.env,
          PATH: [posix(shims), process.env.PATH ?? ""].join(delimiter),
          BACKUP_AGE_RECIPIENT: recipient,
          BACKUP_OFFSITE_HOOK: "",
          BACKUP_MODE: "docker",
          BACKUP_DIR: posix(join(dir, "bk")),
          SHIM_LOG: posix(log),
          SHIM_OUT: posix(out),
        },
      });
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
      expect(backups().map((n) => n.split("-")[0])).toEqual(["db", "files"]);
    });

    it("pg_dump 출력이 PGDMP로 시작하지 않으면(오류 메시지 등) 백업으로 치지 않는다", () => {
      const result = backup({ FAKE_DUMP_GARBAGE: "1" });
      expect(result.status).not.toBe(0);
      expect(backups()).toEqual([]);
    });

    it("파일 백업은 BACKUP_KEEP_FILES(기본 7)로 따로 정리하고 DB 보관 개수는 그대로다", () => {
      const filesDir = join(dir, "files");
      mkdirSync(filesDir);
      mkdirSync(join(dir, "bk"));
      for (let day = 10; day < 19; day++) {
        writeFileSync(join(dir, "bk", `files-202601${day}-030000.tar.age`), "old");
        writeFileSync(join(dir, "bk", `db-202601${day}-030000.dump.age`), "old");
      }
      const result = backup({ BACKUP_FILES_DIR: posix(filesDir), BACKUP_KEEP_FILES: "3" });
      expect(result.status, result.stderr).toBe(0);
      const names = backups();
      expect(names.filter((n) => n.startsWith("files-"))).toHaveLength(3);
      expect(names.filter((n) => n.startsWith("db-"))).toHaveLength(10);
      expect(backup({ BACKUP_KEEP_FILES: "0" }).status).not.toBe(0);
    });

    it("BACKUP_KEEP_FILES를 정하지 않으면 파일 백업은 7개를 남긴다", () => {
      const filesDir = join(dir, "files");
      mkdirSync(filesDir);
      mkdirSync(join(dir, "bk"));
      for (let day = 10; day < 19; day++) writeFileSync(join(dir, "bk", `files-202601${day}-030000.tar.age`), "old");
      expect(backup({ BACKUP_FILES_DIR: posix(filesDir) }).status).toBe(0);
      expect(backups().filter((n) => n.startsWith("files-"))).toHaveLength(7);
    });

    describe("서버 밖 복사 훅 (BACKUP_OFFSITE_HOOK)", () => {
      // 훅은 절대경로(/로 시작)만 받는다. Windows Git bash에서는 C:/x를 /c/x로 바꿔 준다.
      const hookEnv = () => ({ BACKUP_OFFSITE_HOOK: msys(join(shims, "hook")) });
      const seedOld = () => {
        mkdirSync(join(dir, "bk"));
        for (const day of ["01", "02", "03"]) writeFileSync(join(dir, "bk", `db-202601${day}-030000.dump.age`), "old");
      };

      it("성공한 최종 파일 경로들만 인자로 한 번 호출하고, .partial은 넘기지 않는다", () => {
        const filesDir = join(dir, "files");
        mkdirSync(filesDir);
        const result = backup({ ...hookEnv(), BACKUP_FILES_DIR: posix(filesDir) });
        expect(result.status, result.stderr).toBe(0);
        const calls = logged().split("\n").filter((line) => line.startsWith("hook "));
        expect(calls).toHaveLength(1);
        expect(calls[0]).not.toContain(".partial");
        const args = calls[0].slice("hook ".length).split(" ");
        expect(args.map((a) => a.split("/").pop())).toEqual(backups());
        for (const arg of args) expect(arg).toMatch(/\/bk\/(db-\d{8}-\d{6}\.dump|files-\d{8}-\d{6}\.tar)\.age$/);
      });

      it("백업이 실패하면 호출하지 않는다", () => {
        const result = backup({ ...hookEnv(), FAKE_DUMP_FAIL: "1" });
        expect(result.status).not.toBe(0);
        expect(logged()).not.toContain("hook ");
      });

      it("훅이 실패하면 0이 아닌 코드로 끝나고 오래된 백업을 정리하지 않는다", () => {
        seedOld();
        const result = backup({ ...hookEnv(), FAKE_HOOK_RC: "7", BACKUP_KEEP: "1" });
        expect(result.status).not.toBe(0);
        expect(logged()).toContain("hook ");
        // 새 백업 1개 + 오래된 3개가 모두 남는다(정리했다면 1개만 남았을 것이다).
        expect(backups()).toHaveLength(4);
      });

      it("훅이 성공하면 그 뒤에 오래된 백업을 정리한다", () => {
        seedOld();
        const result = backup({ ...hookEnv(), BACKUP_KEEP: "1" });
        expect(result.status, result.stderr).toBe(0);
        expect(backups()).toHaveLength(1);
      });

      it("훅이 없으면 경고만 남기고 계속한다", () => {
        const result = backup();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain("BACKUP_OFFSITE_HOOK가 없어");
        expect(logged()).not.toContain("hook ");
      });

      it("훅이 실행 가능한 파일이 아니면 백업을 만들기 전에 실패한다", () => {
        const result = backup({ BACKUP_OFFSITE_HOOK: msys(join(dir, "missing-hook")) });
        expect(result.status).not.toBe(0);
        expect(backups()).toEqual([]);
      });

      it("상대경로·PATH 이름은 거부한다(검사하는 파일과 실행하는 파일이 달라질 수 있다)", () => {
        // shims가 PATH에 있어 "hook"은 실행은 되지만 절대경로가 아니므로 거부해야 한다.
        const result = backup({ BACKUP_OFFSITE_HOOK: "hook" });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("절대경로");
        expect(backups()).toEqual([]);
        expect(logged()).not.toContain("hook ");
      });

      it.skipIf(process.platform === "win32")("그룹·기타 사용자가 쓸 수 있는 훅 파일은 거부한다", () => {
        const writable = join(dir, "writable-hook");
        writeFileSync(writable, "#!/usr/bin/env bash\necho \"hook $*\" >> \"$SHIM_LOG\"\n");
        chmodSync(writable, 0o775);
        const result = backup({ BACKUP_OFFSITE_HOOK: writable });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("쓰기 가능");
        expect(backups()).toEqual([]);
        expect(logged()).not.toContain("hook ");
      });

      it.skipIf(process.platform === "win32")("find가 실패하면 쓰기 가능 여부를 확인하지 못한 것이므로 통과시키지 않는다(fail-closed)", () => {
        const hook = join(dir, "hook-for-find");
        writeFileSync(hook, "#!/usr/bin/env bash\necho \"hook $*\" >> \"$SHIM_LOG\"\n");
        chmodSync(hook, 0o755);
        const findShim = join(shims, "find");
        writeFileSync(findShim, "#!/usr/bin/env bash\necho \"find: illegal option\" >&2\nexit 1\n");
        chmodSync(findShim, 0o755);
        try {
          const result = backup({ BACKUP_OFFSITE_HOOK: hook });
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain("BACKUP_OFFSITE_HOOK 파일의 권한을 확인하지 못했습니다");
          expect(backups()).toEqual([]);
          expect(logged()).not.toContain("hook ");
        } finally {
          rmSync(findShim, { force: true });
        }
      });

      // .env를 두고 시험해야 하므로 실행마다 따로 임시 루트를 만든다(공용 scriptRoot에는 .env를 두지 않는다).
      describe.skipIf(process.platform === "win32")(".env", () => {
        const runIn = (envMode: number) => {
          const tmpRoot = join(dir, "root");
          copyScripts(tmpRoot);
          writeFileSync(join(tmpRoot, ".env"), `BACKUP_AGE_RECIPIENT=${recipient}\nBACKUP_KEEP=5\n`);
          chmodSync(join(tmpRoot, ".env"), envMode);
          const env = { ...process.env, PATH: [posix(shims), process.env.PATH ?? ""].join(delimiter), SHIM_LOG: posix(log), BACKUP_MODE: "local", BACKUP_DATABASE_URL: "postgresql://x/y", BACKUP_DIR: posix(join(dir, "bk")), BACKUP_OFFSITE_HOOK: "" };
          delete (env as Record<string, string | undefined>).BACKUP_AGE_RECIPIENT;
          return spawnSync(bash!, ["scripts/backup.sh"], { cwd: tmpRoot, encoding: "utf8", input: "", env });
        };

        it("소유자만 쓰는 .env에서 공개키를 읽는다", () => {
          const result = runIn(0o600);
          expect(result.status, result.stderr).toBe(0);
          expect(backups()).toHaveLength(1);
        });

        it("그룹·기타 사용자가 쓸 수 있는 .env는 거부한다", () => {
          const result = runIn(0o666);
          expect(result.status).not.toBe(0);
          expect(result.stderr).toContain("쓰기 가능");
          expect(backups()).toEqual([]);
        });

        it("find가 실패하면 .env 권한을 확인하지 못한 것이므로 통과시키지 않는다(fail-closed)", () => {
          const findShim = join(shims, "find");
          writeFileSync(findShim, "#!/usr/bin/env bash\necho \"find: illegal option\" >&2\nexit 1\n");
          chmodSync(findShim, 0o755);
          try {
            const result = runIn(0o600);
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain(".env의 권한을 확인하지 못했습니다");
            expect(backups()).toEqual([]);
          } finally {
            rmSync(findShim, { force: true });
          }
        });
      });
    });

    it.skipIf(process.platform === "win32")("TERM을 받으면 .partial을 지우고 143으로 끝난다", async () => {
      const env = {
        ...process.env,
        PATH: [posix(shims), process.env.PATH ?? ""].join(delimiter),
        BACKUP_AGE_RECIPIENT: recipient,
        BACKUP_OFFSITE_HOOK: "",
        BACKUP_MODE: "local",
        BACKUP_DATABASE_URL: "postgresql://x/y",
        BACKUP_DIR: posix(join(dir, "bk")),
        SHIM_LOG: posix(log),
        FAKE_DUMP_SLEEP: "1",
      };
      const child = spawn(bash!, ["scripts/backup.sh"], { cwd: scriptRoot, env, stdio: "ignore" });
      const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
      // 가짜 pg_dump가 자는 동안 .partial이 생길 때까지 기다린다.
      for (let i = 0; i < 100 && !backups().some((n) => n.includes(".partial")); i++) await new Promise((r) => setTimeout(r, 100));
      expect(backups().some((n) => n.includes(".partial")), "신호를 보내기 전에 .partial이 있어야 한다").toBe(true);
      const started = Date.now();
      child.kill("SIGTERM");
      expect(await exited).toBe(143);
      expect(Date.now() - started, "pg_dump의 sleep(30초)를 기다리지 않고 바로 끝나야 한다").toBeLessThan(10_000);
      expect(backups()).toEqual([]);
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
        cwd: scriptRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: [posix(shims), process.env.PATH ?? ""].join(delimiter),
          BACKUP_AGE_RECIPIENT: recipient,
          BACKUP_OFFSITE_HOOK: "",
          BACKUP_MODE: "local",
          BACKUP_DATABASE_URL: "postgresql://x/y",
          BACKUP_DIR: posix(join(fixture, "bk")),
          SHIM_LOG: posix(join(fixture, "shim.log")),
        },
      });
      expect(made.status, made.stderr).toBe(0);
      dump = posix(join(fixture, "bk", readdirSync(join(fixture, "bk"))[0]));
      identity = posix(join(fixture, "key.txt"));
    }, 60_000);

    it("--yes로 복호화한 본문을 pg_restore에 넘긴다 (--clean 없이는 객체 삭제 옵션이 없다)", () => {
      const result = restore(["--yes", "--identity", identity, dump]);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(out, "utf8")).toBe("PGDMP-BODY\n");
      expect(logged()).toContain("pg_restore --dbname postgresql://x/new --no-owner --no-privileges --single-transaction --exit-on-error");
      expect(logged()).not.toContain("--clean");
    });

    it("--clean은 pg_restore --clean --if-exists로 넘어간다", () => {
      const result = restore(["--yes", "--clean", "--identity", identity, dump]);
      expect(result.status, result.stderr).toBe(0);
      expect(logged()).toContain("--clean --if-exists");
    });

    // 이슈 183 리뷰: DB가 백업보다 새 스키마면 --clean은 중간에 실패하거나, 성공한 듯 끝나고 db:deploy가 "relation already exists"로 막힌다.
    it("--clean에서 DB에만 있는 마이그레이션이 있으면 아무것도 바꾸기 전에 거부하고 순서를 안내한다", () => {
      const result = restore(["--yes", "--clean", "--identity", identity, dump], { FAKE_DB_MIGRATIONS: "m1 m2_new" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("m2_new");
      expect(result.stderr).toContain("dropdb --force");
      expect(result.stderr).toContain("db:deploy");
      expect(logged()).not.toContain("--clean --if-exists");
      expect(existsSync(out)).toBe(false);
    });

    it("--clean에서 덤프의 마이그레이션 목록을 읽지 못하면 거부한다", () => {
      const result = restore(["--yes", "--clean", "--identity", identity, dump], { FAKE_DUMP_NO_HEADER: "1" });
      expect(result.status).not.toBe(0);
      expect(logged()).not.toContain("--clean --if-exists");
    });

    // 이슈 204: 마이그레이션 표가 없는 DB는 비교할 수 없다. 다른 표가 있으면 --clean 뒤에 섞이므로 거부하고, 비어 있으면 그대로 복원한다.
    it("--clean에서 마이그레이션 표 없이 다른 표가 있는 DB는 거부한다", () => {
      const result = restore(["--yes", "--clean", "--identity", identity, dump], { FAKE_HAS_MIGRATIONS: "f", FAKE_DB_TABLES: "1" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("_prisma_migrations");
      expect(result.stderr).toContain("dropdb --force");
      expect(logged()).not.toContain("--clean --if-exists");
      expect(existsSync(out)).toBe(false);
    });

    it("--clean에서 표가 하나도 없는 DB에는 복원한다", () => {
      const result = restore(["--yes", "--clean", "--identity", identity, dump], { FAKE_HAS_MIGRATIONS: "f", FAKE_DB_TABLES: "0" });
      expect(result.status, result.stderr).toBe(0);
      expect(logged()).toContain("--clean --if-exists");
    });

    it("거부 안내는 app·worker 중지, 백업, 두 파일과 완료 확인, DB 삭제 순서다", () => {
      const { stderr } = restore(["--yes", "--clean", "--identity", identity, dump], { FAKE_DB_MIGRATIONS: "m1 m2_new" });
      const at = ["docker compose stop app worker", "./scripts/backup.sh", "'완료'", "dropdb --force"].map((text) => stderr.indexOf(text));
      expect(at.every((index) => index >= 0), stderr).toBe(true);
      expect(at).toEqual([...at].sort((a, b) => a - b));
      expect(stderr).toMatch(/db-\*.*files-\*/);
    });

    it("DB는 복원됐는데 파일 복원이 실패하면 DB가 이미 바뀌었음을 알린다", () => {
      const filesDir = join(dir, "files");
      mkdirSync(filesDir);
      writeFileSync(join(filesDir, "a.txt"), "hello");
      expect(backup({ BACKUP_FILES_DIR: posix(filesDir), BACKUP_DIR: posix(join(dir, "bk3")) }).status).toBe(0);
      const filesBackup = posix(join(dir, "bk3", readdirSync(join(dir, "bk3")).find((n) => n.startsWith("files-"))!));
      // 폴더 자리에 파일이 있으면 풀 수 없다.
      const target = join(dir, "not-a-dir");
      writeFileSync(target, "");
      const result = restore(["--yes", "--identity", identity, "--files", filesBackup, dump], { RESTORE_FILES_DIR: posix(target) });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("DB는 이미 백업 시점으로 바뀌었고 파일은 일부만 풀렸을 수 있습니다");
      expect(result.stderr).toContain("app·worker를 켜지 말고");
      expect(result.stderr).toContain("--clean으로 다시 실행");
    });

    it.skipIf(process.platform === "win32")("age가 없으면 설치하라고 알리고 끝낸다", () => {
      const bin = join(dir, "no-age");
      mkdirSync(bin);
      for (const tool of ["bash", "dirname"]) symlinkSync(spawnSync("which", [tool], { encoding: "utf8" }).stdout.trim(), join(bin, tool));
      const result = restore(["--yes", "--identity", identity, dump], { PATH: bin });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("age가 설치되어 있지 않습니다");
    });

    // 같은 컴퓨터의 두 compose 프로젝트는 hostname으로 구분되지 않는다(이슈 183 리뷰). 터미널 입력이 필요해 pty를 붙인다.
    it.skipIf(process.platform === "win32")("--clean의 확인 입력은 이 컴퓨터 이름과 compose 프로젝트 이름이다", () => {
      const host = spawnSync("hostname", { encoding: "utf8" }).stdout.trim();
      const answering = (answer: string) =>
        spawnSync("python3", ["-c", PTY_ANSWER, answer, bash!, "scripts/restore.sh", "--clean", "--identity", identity, dump], {
          cwd: scriptRoot,
          encoding: "utf8",
          timeout: 30_000,
          env: {
            ...process.env,
            PATH: [posix(shims), process.env.PATH ?? ""].join(delimiter),
            BACKUP_MODE: "docker",
            FAKE_PROJECT: "classroom-restore",
            SHIM_LOG: posix(log),
            SHIM_OUT: posix(out),
          },
        });
      const hostOnly = answering(host);
      expect(hostOnly.status, hostOnly.stdout).not.toBe(0);
      expect(hostOnly.stdout).toContain("취소했습니다");
      const both = answering(`${host} classroom-restore`);
      expect(both.status, both.stdout).toBe(0);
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
      expect(result.stderr).toContain("복호화할 수 없습니다");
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

    it("docker 모드에서 app 또는 worker가 실행 중이면 복원을 거부한다", () => {
      const result = restore(["--yes", "--identity", identity, dump], { BACKUP_MODE: "docker", FAKE_APP_RUNNING: "1" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("docker compose stop app worker");
      expect(logged()).not.toContain("pg_restore");
      // 재시작을 반복하는 restarting 상태도 실행 중으로 본다.
      expect(logged()).toContain("ps --status running --status restarting -q app worker");
    });

    // ADR 0030: 복원(--no-privileges)은 app·worker 계정의 권한을 되살리지 않는다.
    it("docker 모드는 복원에 성공하면 migrate를 스스로 실행한다", () => {
      const result = restore(["--yes", "--identity", identity, dump], { BACKUP_MODE: "docker" });
      expect(result.status, result.stderr).toBe(0);
      const calls = logged();
      expect(calls).toContain("docker compose run --rm --build migrate");
      expect(calls.indexOf("run --rm --build migrate")).toBeGreaterThan(calls.indexOf("exec pg_restore"));
    });

    it("migrate가 실패하면 app·worker를 켜지 말라고 알리고 실패한다", () => {
      const result = restore(["--yes", "--identity", identity, dump], { BACKUP_MODE: "docker", FAKE_MIGRATE_RC: "1" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("app·worker를 켜지 말");
      expect(result.stderr).toContain("docker compose run --rm --build migrate");
    });

    it("local 모드는 migrate를 실행하지 않고 안내만 한다", () => {
      const result = restore(["--yes", "--identity", identity, dump]);
      expect(result.status, result.stderr).toBe(0);
      expect(logged()).not.toContain("docker");
      expect(result.stderr).toContain("pnpm db:deploy");
    });

    it("확인 화면에 이 컴퓨터 이름, 복원 대상, 실제 DB 이름을 보여 준다", () => {
      const local = restore(["--yes", "--identity", identity, dump]);
      expect(local.stderr).toContain("이 컴퓨터:");
      expect(local.stderr).toContain("대상 DB 이름: new");
      // 프로젝트 이름은 compose에 묻는다: .env의 COMPOSE_PROJECT_NAME은 셸 환경변수에 없어 폴더 이름으로 짐작하면 틀린다(이슈 183).
      const docker = restore(["--yes", "--identity", identity, dump], { BACKUP_MODE: "docker", FAKE_PROJECT: "classroom-restore" });
      expect(docker.stderr).toContain("프로젝트 'classroom-restore'");
      expect(docker.stderr).toContain("대상 DB 이름: classroom");
    });
  });
});

// 로컬(Windows 등)에서 bash가 없으면 위 검사를 건너뛰지만, CI에서는 조용히 건너뛰지 않는다.
describe("셸 스크립트 검사 환경", () => {
  it.skipIf(!process.env.CI)("CI에는 bash와 script(tty 시험용)가 있다", () => {
    expect(bash, "bash를 찾을 수 없습니다").toBeDefined();
    expect(hasScript, "util-linux script를 찾을 수 없습니다").toBe(true);
  });
});
