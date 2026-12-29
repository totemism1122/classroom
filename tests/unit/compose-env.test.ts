import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

// ADR 0030(이슈 198): app·worker 컨테이너에는 superuser 비밀번호를 주지 않는다. app은 `.env` 전체가 아니라 아래에 적은 값만 받는다.
// 새 환경변수를 코드나 .env.example에 더하면 여기서 "준다/주지 않는다"를 정하게 한다.
const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

type Service = {
  env_file?: unknown;
  environment?: Record<string, string>;
  profiles?: string[];
  build?: string | { context?: string; target?: string };
  volumes?: string[];
  depends_on?: string[] | Record<string, { condition: string }>;
  command?: string[];
  healthcheck?: { test: string[] };
};
const { services } = parse(read("docker-compose.yml")) as { services: Record<string, Service> };

const APP_GETS = ["AI_DAILY_LIMIT_PER_STUDENT", "AI_MODEL", "AI_MONTHLY_BUDGET_USD", "ANTHROPIC_API_KEY", "CODE_PEPPER", "DATABASE_URL", "FILES_DIR", "SESSION_SECRET", "SITE_DOMAIN", "TZ", "UV_THREADPOOL_SIZE"];
const APP_NOT_GIVEN = [
  // 소유자(superuser)·worker의 비밀번호
  "POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "APP_DB_PASSWORD", "WORKER_DB_PASSWORD", // APP_DB_PASSWORD는 compose가 DATABASE_URL 안에만 넣는다
  // 호스트의 백업 스크립트와 개발용 시드만 읽는다
  "BACKUP_AGE_RECIPIENT", "BACKUP_KEEP", "BACKUP_KEEP_FILES", "BACKUP_DIR", "BACKUP_OFFSITE_HOOK",
  "SEED_YOUTUBE_URL", "SEED_VIMEO_URL", "SEED_GDOC_DOCUMENT_URL", "SEED_GDOC_SHEET_URL", "SEED_GDOC_SLIDES_URL",
];
/** 코드가 읽지만 compose가 주지 않는 것: 이미지·프레임워크가 정하거나 시험에서만 쓴다. ANTHROPIC_BASE_URL은 운영에서 loopback만 받으므로 주지 않는다. */
const NOT_FROM_COMPOSE = ["NODE_ENV", "HOSTNAME", "NEXT_RUNTIME", "CLASSROOM_RUNTIME", "E2E_CLOCK_FILE", "E2E_CLOCK_DB_TOKEN", "ANTHROPIC_BASE_URL"];

const exampleKeys = [...read(".env.example").matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);

function sourceFiles(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return path === "src/generated" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("docker-compose.yml 환경변수 (ADR 0030)", () => {
  it("app은 env_file 없이 정해 둔 값만 받는다", () => {
    expect(services.app.env_file).toBeUndefined();
    expect(Object.keys(services.app.environment ?? {}).sort()).toEqual(APP_GETS);
    expect(services.app.environment?.SITE_DOMAIN).toMatch(/^\$\{SITE_DOMAIN:\?/); // 시험 시계 가드가 이 값으로 운영을 알아본다
  });

  it.each([
    ["app", "classroom_app", "APP_DB_PASSWORD"],
    ["worker", "classroom_worker", "WORKER_DB_PASSWORD"],
  ])("%s는 자기 계정으로만 접속하고 다른 비밀번호를 받지 않는다", (name, role, variable) => {
    const environment = services[name].environment!;
    expect(environment.DATABASE_URL).toMatch(new RegExp(`^postgresql://${role}:\\$\\{${variable}:\\?[^}]+\\}@db:5432/\\$\\{POSTGRES_DB:\\?[^}]+\\}$`));
    const others = Object.entries(environment).filter(([key]) => key !== "DATABASE_URL").map(([key, value]) => `${key}=${value}`).join("\n");
    expect(others).not.toMatch(/POSTGRES_|_DB_PASSWORD|DATABASE_URL/);
    expect(environment.DATABASE_URL).not.toMatch(/POSTGRES_USER|POSTGRES_PASSWORD/);
  });

  it(".env.example의 모든 키가 app에 주는 것과 주지 않는 것 중 하나다", () => {
    expect(exampleKeys).toEqual(expect.arrayContaining(["DATABASE_URL", "APP_DB_PASSWORD", "WORKER_DB_PASSWORD", "SITE_DOMAIN"]));
    for (const key of exampleKeys) expect([APP_GETS.includes(key), APP_NOT_GIVEN.includes(key)], key).toContain(true);
    expect(APP_GETS.filter((key) => APP_NOT_GIVEN.includes(key))).toEqual([]);
  });

  it("app·worker 코드가 읽는 환경변수는 compose가 주거나 주지 않는 까닭이 정해져 있다", () => {
    const found = new Set<string>();
    for (const file of [...sourceFiles("src"), ...sourceFiles("worker/src")]) {
      for (const m of read(file).matchAll(/\benv\.([A-Z][A-Z0-9_]*)|\benv\[["']([A-Z][A-Z0-9_]*)["']\]/g)) found.add(m[1] ?? m[2]);
    }
    expect([...found]).toEqual(expect.arrayContaining(["SESSION_SECRET", "CODE_PEPPER", "SITE_DOMAIN", "FILES_DIR"]));
    const workerGets = Object.keys(services.worker.environment ?? {}); // app에는 주지 않는 것(CONVERTER_DIR)
    expect([...found].filter((key) => !APP_GETS.includes(key) && !workerGets.includes(key) && !NOT_FROM_COMPOSE.includes(key))).toEqual([]);
  });
});

describe("docker-compose.yml migrate 서비스 (ADR 0030)", () => {
  it("tools 프로필의 일회성 서비스이고 build 단계 이미지로 db:deploy를 돌린다", () => {
    const { migrate } = services;
    expect(migrate.profiles).toEqual(["tools"]);
    expect(migrate.build).toEqual({ context: ".", target: "build" });
    expect(migrate.env_file).toBe(".env");
    expect(migrate.volumes).toEqual(["files:/data/files"]);
    expect(migrate.command).toEqual(["pnpm", "db:deploy"]);
    expect(migrate.depends_on).toEqual({ db: { condition: "service_healthy" } });
    expect(services.db.healthcheck?.test.join(" ")).toMatch(/pg_isready -q -h 127\.0\.0\.1 /);
  });

  it("db:deploy는 Prisma 마이그레이션, pg-boss 마이그레이션, 권한 주기를 차례로 한다", () => {
    const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    const at = ["prisma migrate deploy", "scripts/pgboss-migrate.ts", "scripts/db-roles.ts"].map((step) => scripts["db:deploy"].indexOf(step));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it("db:migrate에 더한 인자는 prisma migrate dev가 받고, 이어서 pg-boss 마이그레이션을 한다", () => {
    const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    const bin = mkdtempSync(join(tmpdir(), "classroom-dbmigrate-"));
    try {
      for (const name of ["prisma", "tsx"]) writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*"\n`, { mode: 0o755 });
      // pnpm은 인자를 스크립트 문자열 끝에 붙여 셸로 실행한다.
      const run = spawnSync("sh", ["-c", `${scripts["db:migrate"]} --name add_x`], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      expect(run.stdout.trim().split("\n")).toEqual(["prisma migrate dev --name add_x", "tsx --env-file-if-exists=.env scripts/pgboss-migrate.ts"]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  // `docker compose build`는 꺼진 프로필의 서비스를 빌드하지 않는다: --build가 없으면 옛 이미지(옛 마이그레이션·권한 목록)가 돈다.
  it.each(["docs/deploy-checklist.md", "docs/deploy-rehearsal.md", "scripts/restore.sh"])("%s의 migrate 실행에는 모두 --build가 있다", (path) => {
    const runs = read(path).match(/docker compose run [^\n`]*\bmigrate\b/g) ?? [];
    expect(runs.length).toBeGreaterThan(0);
    for (const line of runs) expect(line).toContain("--build");
    expect(read(path)).not.toContain("classroom-migrate");
  });
});
