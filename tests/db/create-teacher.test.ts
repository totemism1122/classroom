import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { verifyPassword } from "@/modules/auth/password";
import { createSession, findActiveSession } from "@/modules/auth/session";
import { verifyTotpCode } from "@/modules/auth/totp";
import { decryptSecret } from "@/modules/auth/totp-secret";
import { TEST_SESSION_SECRET, TEST_TOTP_ENC_KEY } from "../support/test-secrets";
import { codeFor, secretFromUri } from "./teacher-fixtures";
import { createTestDb } from "./helpers";

const root = join(import.meta.dirname, "..", "..");
const EMAIL = "ct-owner@example.test";
const PASSWORD = "Owner-Password-Long-1";

let db: PrismaClient;
// 이 테스트의 전제는 "owner 0명"이다. 다른 테스트 파일(시드 등)이 남긴 owner는 잠시 teacher로 내려 두었다가 끝나면 되돌린다.
let demotedOwnerIds: string[] = [];

function run(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/create-teacher.ts", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, SESSION_SECRET: TEST_SESSION_SECRET, TOTP_ENC_KEY: TEST_TOTP_ENC_KEY, TEACHER_PASSWORD: PASSWORD, ...env },
  });
}

beforeAll(async () => {
  vi.stubEnv("TOTP_ENC_KEY", TEST_TOTP_ENC_KEY);
  db = createTestDb();
  demotedOwnerIds = (await db.teacher.findMany({ where: { role: "owner" }, select: { id: true } })).map((t) => t.id);
  await db.teacher.updateMany({ where: { id: { in: demotedOwnerIds } }, data: { role: "teacher" } });
  expect(await db.teacher.count({ where: { role: "owner" } })).toBe(0);
});
afterAll(async () => {
  await db.auditLog.deleteMany({ where: { action: { in: ["teacher.create_owner", "teacher.recover_owner"] } } });
  await db.teacher.deleteMany({ where: { email: { startsWith: "ct-" } } });
  await db.teacher.updateMany({ where: { id: { in: demotedOwnerIds } }, data: { role: "owner" } });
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

describe("scripts/create-teacher.ts --recover (ADR 0014: owner 복구는 서버 셸에서만)", () => {
  const tempOf = (stdout: string) => /임시 비밀번호: (\S{16})\s*$/m.exec(stdout)?.[1];

  it("새 임시 비밀번호를 한 번 출력하고 TOTP·세션을 폐기하며 must_change_password를 켠다", async () => {
    const owner = await db.teacher.findUniqueOrThrow({ where: { email: EMAIL } });
    const { token } = await createSession({ teacherId: owner.id, mfaPending: false });
    expect(await findActiveSession(token)).not.toBeNull();

    const result = run(["--recover", EMAIL.toUpperCase()]);
    expect(result.status, result.stderr).toBe(0);
    const temp = tempOf(result.stdout);
    expect(temp).toBeDefined();
    expect(result.stdout.match(new RegExp(temp as string, "g"))).toHaveLength(1);
    expect(result.stdout).not.toContain(PASSWORD);

    const row = await db.teacher.findUniqueOrThrow({ where: { id: owner.id } });
    expect(row).toMatchObject({ role: "owner", mustChangePassword: true, totpSecretEnc: null, totpEnabledAt: null, totpPendingSecretEnc: null, disabledAt: null });
    expect(row.tempPasswordExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600_000);
    expect(await verifyPassword(row.passwordHash, temp as string)).toBe(true);
    expect(await verifyPassword(row.passwordHash, PASSWORD)).toBe(false);
    expect(await findActiveSession(token)).toBeNull();

    const audit = await db.auditLog.findMany({ where: { action: "teacher.recover_owner" } });
    expect(audit).toMatchObject([{ actorType: "system", actorId: null, target: owner.id }]);
    expect(JSON.stringify({ row, audit })).not.toContain(temp as string);
  });

  it("없는 이메일·owner가 아닌 교사는 거부하고 아무것도 바꾸지 않는다", async () => {
    await db.teacher.create({ data: { email: "ct-plain@example.test", passwordHash: "x", role: "teacher" } });
    const before = await db.teacher.findMany({ where: { email: { startsWith: "ct-" } }, orderBy: { email: "asc" } });
    for (const email of ["ct-nobody@example.test", "ct-plain@example.test"]) {
      const result = run(["--recover", email]);
      expect(result.status, email).toBe(1);
      expect(tempOf(result.stdout)).toBeUndefined();
    }
    expect(await db.teacher.findMany({ where: { email: { startsWith: "ct-" } }, orderBy: { email: "asc" } })).toEqual(before);
  });
});
