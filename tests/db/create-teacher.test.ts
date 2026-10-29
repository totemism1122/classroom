import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { verifyPassword } from "@/modules/auth/password";
import { verifyTotpCode } from "@/modules/auth/totp";
import { decryptSecret } from "@/modules/auth/totp-secret";
import { TEST_TOTP_ENC_KEY } from "../support/test-secrets";
import { codeFor, secretFromUri } from "./teacher-fixtures";
import { createTestDb } from "./helpers";

const root = join(import.meta.dirname, "..", "..");
const EMAIL = "ct-owner@example.test";
const PASSWORD = "Owner-Password-Long-1";

let db: PrismaClient;

function run(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/create-teacher.ts", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, TOTP_ENC_KEY: TEST_TOTP_ENC_KEY, TEACHER_PASSWORD: PASSWORD, ...env },
  });
}

beforeAll(async () => {
  vi.stubEnv("TOTP_ENC_KEY", TEST_TOTP_ENC_KEY);
  db = createTestDb();
  // 다른 시험 파일이 남긴 owner가 없어야 한다(각 파일이 자기 교사를 지운다).
  expect(await db.teacher.count({ where: { role: "owner" } })).toBe(0);
});
afterAll(async () => {
  await db.auditLog.deleteMany({ where: { action: "teacher.create_owner" } });
  await db.teacher.deleteMany({ where: { email: { startsWith: "ct-" } } });
  await db.$disconnect();
  vi.unstubAllEnvs();
});

describe("scripts/create-teacher.ts", () => {
  it("정책에 어긋난 비밀번호·이메일은 거부하고 아무것도 만들지 않는다", async () => {
    const short = run(["--email", EMAIL], { TEACHER_PASSWORD: "short-pass" });
    expect(short.status).toBe(1);
    expect(short.stderr).toContain("12자");
    const badEmail = run(["--email", "not-an-email"]);
    expect(badEmail.status).toBe(1);
    expect(await db.teacher.count({ where: { email: { startsWith: "ct-" } } })).toBe(0);
  });

  it("TOTP_ENC_KEY가 없으면 DB를 건드리기 전에 멈춘다", async () => {
    const result = run(["--email", EMAIL], { TOTP_ENC_KEY: "" });
    expect(result.status).toBe(1);
    expect(await db.teacher.count({ where: { email: EMAIL } })).toBe(0);
  });

  it("owner를 만들고 otpauth URI를 한 번 출력한다", async () => {
    const result = run(["--email", ` ${EMAIL.toUpperCase()} `]);
    expect(result.status, result.stderr).toBe(0);
    const uris = result.stdout.match(/otpauth:\/\/\S+/g) ?? [];
    expect(uris).toHaveLength(1);
    expect(result.stdout).not.toContain(PASSWORD);

    const row = await db.teacher.findUniqueOrThrow({ where: { email: EMAIL } });
    expect(row).toMatchObject({ role: "owner", mustChangePassword: false, disabledAt: null, totpPendingSecretEnc: null });
    expect(row.totpEnabledAt).not.toBeNull();
    expect(row.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(row.passwordHash, PASSWORD)).toBe(true);

    // 출력한 URI의 비밀이 DB의 암호문과 같고, 그 비밀의 코드가 통과한다. 평문은 DB에 없다.
    const secret = secretFromUri(uris[0] as string);
    expect(decryptSecret(row.totpSecretEnc!, row.id)).toBe(secret);
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(verifyTotpCode(secret, codeFor(secret), new Date()).valid).toBe(true);
    const audit = await db.auditLog.findMany({ where: { action: "teacher.create_owner" } });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(secret);
  });

  it("이미 owner가 있으면 거부한다 (다른 이메일이어도)", async () => {
    const result = run(["--email", "ct-second@example.test"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("이미 owner");
    expect(result.stdout).not.toContain("otpauth://");
    expect(await db.teacher.count({ where: { email: "ct-second@example.test" } })).toBe(0);
  });
});
