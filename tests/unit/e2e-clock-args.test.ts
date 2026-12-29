import { describe, expect, it } from "vitest";
import { assertClockAppsInCi, wantsClockApps } from "../e2e/support/run";

// ADR 0025 5절: 시계 앱은 시계 프로젝트를 돌릴 때만 띄운다(--project로 기본 프로젝트만 고르면 기동 시간을 쓰지 않는다). win32는 지원하지 않는다.

describe("wantsClockApps", () => {
  it("프로젝트를 고르지 않으면 띄운다", () => {
    expect(wantsClockApps([], "darwin", {})).toBe(true);
    expect(wantsClockApps(["tests/e2e/smoke.spec.ts"], "linux", {})).toBe(true);
  });

  it("시계 프로젝트가 하나라도 있으면 띄우고, 기본 프로젝트만이면 띄우지 않는다", () => {
    expect(wantsClockApps(["--project=ipad-clock"], "darwin", {})).toBe(true);
    expect(wantsClockApps(["--project", "chromebook-clock", "--project=ipad"], "darwin", {})).toBe(true);
    expect(wantsClockApps(["--project=ipad"], "darwin", {})).toBe(false);
    expect(wantsClockApps(["-p", "chromebook"], "darwin", {})).toBe(false);
  });

  it("win32와 E2E_NO_CLOCK=1은 띄우지 않는다", () => {
    expect(wantsClockApps([], "win32", {})).toBe(false);
    expect(wantsClockApps([], "linux", { E2E_NO_CLOCK: "1" })).toBe(false);
  });
});

describe("assertClockAppsInCi", () => {
  it("CI가 아니면 어떤 구성이든 통과한다", () => {
    expect(() => assertClockAppsInCi(["--project=ipad"], "darwin", {})).not.toThrow();
    expect(() => assertClockAppsInCi([], "linux", { E2E_NO_CLOCK: "1" })).not.toThrow();
  });

  it("CI에서 시계 앱을 띄우는 구성은 통과한다", () => {
    expect(() => assertClockAppsInCi([], "linux", { CI: "true" })).not.toThrow();
    expect(() => assertClockAppsInCi(["--project=ipad", "--project=ipad-clock"], "linux", { CI: "true" })).not.toThrow();
  });

  it("CI에서 기본 프로젝트만 골라 적은 실행은 통과한다(시계 프로젝트는 다른 작업이 돈다, 이슈 274)", () => {
    expect(() => assertClockAppsInCi(["--project=ipad", "--project=chromebook"], "linux", { CI: "true" })).not.toThrow();
  });

  it("CI에서 프로젝트를 고르지 않거나 시계 프로젝트를 골랐는데 시계 앱을 띄울 수 없으면 실패한다", () => {
    expect(() => assertClockAppsInCi([], "linux", { CI: "true", E2E_NO_CLOCK: "1" })).toThrow("CI");
    expect(() => assertClockAppsInCi(["--project=ipad-clock"], "linux", { CI: "true", E2E_NO_CLOCK: "1" })).toThrow("CI");
    expect(() => assertClockAppsInCi(["-p", "chromebook-clock"], "win32", { CI: "true" })).toThrow("CI");
    expect(() => assertClockAppsInCi([], "win32", { CI: "true" })).toThrow("CI");
  });
});
