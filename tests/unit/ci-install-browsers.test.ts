import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

// CI의 브라우저 설치가 느린 미러에 묶이면 시도를 끊고 한 번만 다시 한다(#274 후속, scripts/ci-install-browsers.sh).

const root = join(import.meta.dirname, "..", "..");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// timeout·pnpm·sudo·sleep을 가짜로 바꿔 돌린다. 가짜 pnpm은 처음 `failures`번, 가짜 dpkg는 처음 `locked`번 실패한다.
function run(failures: number, locked = 0) {
  const dir = mkdtempSync(join(tmpdir(), "install-browsers-"));
  dirs.push(dir);
  const log = join(dir, "calls");
  const stubs: Record<string, string> = {
    timeout: `echo "timeout $1 $2" >> '${log}'; shift 2; exec "$@"`,
    pnpm: `echo "pnpm $*" >> '${log}'; [ "$(grep -c '^pnpm' '${log}')" -gt ${failures} ]`,
    sudo: `echo "sudo $*" >> '${log}'; [ "$1" != dpkg ] || [ "$(grep -c '^sudo dpkg' '${log}')" -gt ${locked} ]`,
    sleep: `echo "sleep $*" >> '${log}'`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const { status } = spawnSync("bash", [join(root, "scripts/ci-install-browsers.sh"), "chromium", "webkit"], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  return { status, calls: readFileSync(log, "utf8").trim().split("\n") };
}

const INSTALL = ["timeout --kill-after=30s 6m", "pnpm exec playwright install --with-deps chromium webkit"];
const KILL = "sudo pkill -KILL -x apt-get|dpkg";
const CONFIGURE = "sudo dpkg --configure -a";

describe.skipIf(process.platform === "win32")("ci-install-browsers.sh", () => {
  it("성공하면 6분 제한 안에서 한 번만 설치한다", () => {
    expect(run(0)).toEqual({ status: 0, calls: INSTALL });
  });

  it("실패하면 남은 apt·dpkg를 정리하고 한 번 더 설치한다", () => {
    expect(run(1)).toEqual({ status: 0, calls: [...INSTALL, KILL, CONFIGURE, ...INSTALL] });
  });

  it("dpkg 잠금이 아직 안 풀렸으면 잠시 뒤 다시 정리한다", () => {
    expect(run(1, 2)).toEqual({ status: 0, calls: [...INSTALL, KILL, CONFIGURE, "sleep 5", CONFIGURE, "sleep 5", CONFIGURE, ...INSTALL] });
  });

  it("dpkg 정리가 세 번 실패하면 다시 설치하지 않고 실패로 끝난다", () => {
    const { status, calls } = run(1, 3);
    expect(status).not.toBe(0);
    expect(calls).toEqual([...INSTALL, KILL, CONFIGURE, "sleep 5", CONFIGURE, "sleep 5", CONFIGURE]);
  });

  it("두 번 실패하면 실패로 끝난다", () => {
    const { status, calls } = run(2);
    expect(status).not.toBe(0);
    expect(calls).toEqual([...INSTALL, KILL, CONFIGURE, ...INSTALL]);
  });
});

describe("ci.yml의 브라우저 설치 단계", () => {
  type Step = { run?: string; "timeout-minutes"?: number };
  const jobs = (parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps: Step[] }> }).jobs;

  it("e2e 작업마다 이 스크립트를 제한 시간을 두고 돈다", () => {
    for (const name of ["e2e", "e2e-clock"]) {
      const install = jobs[name].steps.filter((step) => step.run?.includes("ci-install-browsers.sh"));
      expect(install.map((step) => step["timeout-minutes"]), name).toEqual([14]);
    }
  });
});
