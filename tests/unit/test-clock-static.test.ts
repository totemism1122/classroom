import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// ADR 0025 4절 ②·④: E2E 시험용 서버 시계의 이름(환경변수·훅 슬롯·설치 함수·경고 문구)이 나올 수 있는 파일을 허용 목록으로 한정한다.
// 운영 설정(compose·Dockerfile·.env.example·Caddyfile·workflows)은 허용 목록에 없으므로 이름이 새 파일이 생겨도 이 시험이 잡는다.

const root = process.cwd();
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", ".claude", "test-results", "e2e-logs", "playwright-report", "generated", "public"]);
const SKIP_FILES = new Set([".env", "pnpm-lock.yaml"]);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (SKIP_DIRS.has(name) || SKIP_FILES.has(name)) return [];
    const stat = statSync(path);
    return stat.isDirectory() ? walk(path) : stat.size < 2_000_000 ? [path] : [];
  });
}
const files = walk(root)
  .map((p) => ({ path: relative(root, p).split(sep).join("/"), text: readFileSync(p, "utf8") }))
  .filter((f) => !f.text.includes("\0"));

const ADR = "docs/decisions/0025-e2e-test-clock.md";
// 이름 → 나올 수 있는 파일(정확한 경로 또는 `접두사/`)
const ALLOWED: Record<string, string[]> = {
  E2E_CLOCK_FILE: ["src/instrumentation.ts", "src/lib/test-clock-install.ts", "tests/", ADR, "ARCHITECTURE.md"],
  E2E_CLOCK_DB_TOKEN: ["src/lib/test-clock-install.ts", "tests/", ADR, "ARCHITECTURE.md"],
  "TEST CLOCK ENABLED": ["src/lib/test-clock-install.ts", "tests/", ADR],
  installServerClock: ["src/lib/time.ts", "src/lib/test-clock-install.ts", "tests/", ADR],
  "classroom.serverClock": ["src/lib/time.ts", "tests/", ADR],
};
const allowed = (path: string, list: string[]) => list.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));

describe("시험 시계의 이름은 허용된 파일에만 나온다 (ADR 0025 4절)", () => {
  it("저장소 안의 모든 출현이 허용 목록 안이다", () => {
    expect(files.length).toBeGreaterThan(300);
    const offenders = Object.entries(ALLOWED).flatMap(([name, list]) => files.filter((f) => f.text.includes(name) && !allowed(f.path, list)).map((f) => `${name}: ${f.path}`));
    expect(offenders).toEqual([]);
  });

  it("운영 설정 파일이 실제로 있고, 시계 이름이 하나도 없다", () => {
    const production = ["docker-compose.yml", "Dockerfile", "worker/Dockerfile", "converter/Dockerfile", ".env.example", "Caddyfile", ".dockerignore", ".github/workflows/ci.yml"];
    for (const path of production) expect(existsSync(join(root, path)), path).toBe(true);
    for (const f of files.filter((f) => production.includes(f.path) || f.path.startsWith(".github/workflows/"))) {
      for (const name of Object.keys(ALLOWED)) expect(f.text.includes(name), `${f.path}에 ${name}`).toBe(false);
    }
  });

  it("앱과 worker 운영 이미지에는 운영 표지가 있다(표지가 있으면 시험 시계 기동이 거부된다)", () => {
    for (const path of ["Dockerfile", "worker/Dockerfile"]) {
      const text = files.find((f) => f.path === path)!.text;
      expect(text, path).toMatch(/^\s*(ENV\s+)?.*CLASSROOM_RUNTIME=production-image/m);
    }
  });

  it("검사가 위반을 실제로 잡는다", () => {
    expect(allowed("docker-compose.yml", ALLOWED.E2E_CLOCK_FILE)).toBe(false);
    expect(allowed("Dockerfile", ALLOWED.installServerClock)).toBe(false);
    expect(allowed("src/modules/ai/limits.ts", ALLOWED["classroom.serverClock"])).toBe(false);
    expect(allowed("tests/e2e/support/run.ts", ALLOWED.E2E_CLOCK_FILE)).toBe(true);
  });
});
