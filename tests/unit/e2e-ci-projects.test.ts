import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

// 이슈 274: CI는 e2e를 여러 작업으로 나눠 돈다. 어느 작업에도 들지 않은 Playwright 프로젝트가 생기면 여기서 실패한다.
// 작업은 `--project`로만 고르고 파일·이름 필터를 주지 않아야, 프로젝트가 다 들어간 것이 곧 시험이 다 들어간 것이다.

type Step = { run?: string; if?: string; env?: Record<string, string>; "continue-on-error"?: unknown };
type Job = { if?: string; "continue-on-error"?: unknown; strategy?: { matrix?: { include?: Record<string, string>[] } }; steps: Step[] };

const root = join(import.meta.dirname, "..", "..");
const jobs = (parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs;

// 매트릭스를 펼친 `pnpm e2e` 실행 하나하나.
const runs = Object.entries(jobs).flatMap(([job, { steps, strategy, if: jobIf, "continue-on-error": jobContinues }]) =>
  steps
    .filter((step) => step.run?.includes("pnpm e2e"))
    .flatMap((step) =>
      (strategy?.matrix?.include ?? [{}]).map((values: Record<string, string>) => ({
        job,
        skippable: jobIf !== undefined || step.if !== undefined,
        failureIgnored: jobContinues !== undefined || step["continue-on-error"] !== undefined,
        args: step.run!.trim().replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, key: string) => values[key]).split(/\s+/).slice(2),
        env: step.env ?? {},
      })),
    ),
);

async function configProjects(): Promise<string[]> {
  vi.stubEnv("E2E_HTTPS_PORT", "1"); // 설정이 요구하는 값. 목록만 읽으므로 아무것도 띄우지 않는다.
  vi.stubEnv("E2E_CLOCK_DIR", "unused"); // 있어야 시계 프로젝트가 설정에 들어간다
  const { default: config } = await import("../../playwright.config");
  return config.projects!.map((project) => project.name!);
}

afterAll(() => vi.unstubAllEnvs());

describe("CI의 e2e 작업 나누기", () => {
  it("`pnpm e2e`에는 --project=이름만 준다", () => {
    expect(runs.length).toBeGreaterThan(0);
    for (const { job, args } of runs) {
      expect(args.length, job).toBeGreaterThan(0);
      for (const arg of args) expect(arg, job).toMatch(/^--project=[\w-]+$/);
    }
  });

  it("설정의 모든 프로젝트가 꼭 한 번씩 어느 작업에 든다", async () => {
    const inCi = runs.flatMap(({ args }) => args.map((arg) => arg.slice("--project=".length)));
    expect(inCi.sort()).toEqual((await configProjects()).sort());
  });

  it("어느 실행도 조건으로 건너뛰지 않는다", () => {
    expect(runs.filter((run) => run.skippable)).toEqual([]);
  });

  it("어느 실행의 실패도 무시하지 않는다(continue-on-error 없음)", () => {
    expect(runs.filter((run) => run.failureIgnored)).toEqual([]);
  });

  it("시계 프로젝트는 기기마다 따로, 워커 하나로 돈다(시계 하나를 나눠 쓰며 잠금을 기다리지 않게)", () => {
    const clockRuns = runs.filter(({ args }) => args.some((arg) => arg.endsWith("-clock")));
    expect(clockRuns.map((run) => run.args)).toEqual([["--project=ipad-clock"], ["--project=chromebook-clock"]]);
    for (const run of clockRuns) expect(run.env.E2E_WORKERS).toBe("1");
  });
});
