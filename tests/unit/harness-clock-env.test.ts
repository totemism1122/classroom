import { afterEach, describe, expect, it } from "vitest";
import { childEnv } from "../e2e/support/harness";

// ADR 0025 4절: 셸에 시험 시계 변수가 있어도 하네스가 띄우는 서비스는 명시적으로 받지 않으면 받지 못한다.

const saved = { file: process.env.E2E_CLOCK_FILE, token: process.env.E2E_CLOCK_DB_TOKEN };
afterEach(() => {
  for (const [name, value] of [["E2E_CLOCK_FILE", saved.file], ["E2E_CLOCK_DB_TOKEN", saved.token]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("하네스 자식 프로세스의 환경", () => {
  it("셸의 시험 시계 변수는 상속되지 않는다", () => {
    process.env.E2E_CLOCK_FILE = "/tmp/from-shell";
    process.env.E2E_CLOCK_DB_TOKEN = "from-shell";
    const env = childEnv({ PORT: "1" });
    expect(env.E2E_CLOCK_FILE).toBeUndefined();
    expect(env.E2E_CLOCK_DB_TOKEN).toBeUndefined();
    expect(env.PORT).toBe("1");
    expect("E2E_CLOCK_FILE" in env).toBe(false);
  });

  it("하네스가 명시해서 준 값은 그대로 간다", () => {
    process.env.E2E_CLOCK_FILE = "/tmp/from-shell";
    expect(childEnv({ E2E_CLOCK_FILE: "/tmp/given", E2E_CLOCK_DB_TOKEN: "t" })).toMatchObject({ E2E_CLOCK_FILE: "/tmp/given", E2E_CLOCK_DB_TOKEN: "t" });
  });

  it("개발 셸의 운영 설정(SITE_DOMAIN·운영 표지)도 상속되지 않는다", () => {
    process.env.SITE_DOMAIN = "class.example.kr";
    process.env.CLASSROOM_RUNTIME = "production-image";
    const env = childEnv();
    expect(env.SITE_DOMAIN).toBeUndefined();
    expect(env.CLASSROOM_RUNTIME).toBeUndefined();
    delete process.env.SITE_DOMAIN;
    delete process.env.CLASSROOM_RUNTIME;
  });

  it("다른 환경변수는 상속된다", () => {
    expect(childEnv().PATH).toBe(process.env.PATH);
  });
});
