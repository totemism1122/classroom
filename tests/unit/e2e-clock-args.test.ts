import { describe, expect, it } from "vitest";
import { wantsClockApps } from "../e2e/support/run";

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
