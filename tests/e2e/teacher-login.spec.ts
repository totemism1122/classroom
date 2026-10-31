import { expect, test } from "@playwright/test";
import { generateSync } from "otplib";
import { hashPassword } from "@/modules/auth/password";
import { generateTotpSecret } from "@/modules/auth/totp";
import { encryptSecret } from "@/modules/auth/totp-secret";
import { createTestDb } from "../db/helpers";
import { pageFetch } from "./support/page-fetch";

// 실제 브라우저가 https에서 교사 로그인 두 단계의 Set-Cookie를 저장·전송하는지 API 경로만 확인한다(화면은 #8).
// 두 뷰포트 프로젝트가 병렬로 돌므로 프로젝트마다 교사 계정을 따로 만든다(같은 TOTP step 코드 재사용 거부 때문).

const PASSWORD = "e2e-Teacher-Password-1";

test("교사: 비밀번호만으로는 admin 불가 → TOTP 후 정식 세션 → 로그아웃", async ({ page, context }, testInfo) => {
  const email = `e2e-login-${testInfo.project.name}@example.test`;
  const secret = generateTotpSecret();
  const id = crypto.randomUUID();
  const db = createTestDb();
  try {
    await db.teacher.deleteMany({ where: { email } });
    await db.teacher.create({
      data: {
        id,
        email,
        passwordHash: await hashPassword(PASSWORD),
        role: "owner",
        totpSecretEnc: encryptSecret(secret, id),
        totpEnabledAt: new Date(),
      },
    });
  } finally {
    await db.$disconnect();
  }

  await page.goto("/");
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(401);

  const wrong = await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email, password: "wrong-password-xyz" } });
  expect(wrong.status).toBe(401);
  expect(wrong.body).toEqual({ error: { code: "invalid_credentials", message: expect.any(String) } });

  const login = await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email: email.toUpperCase(), password: PASSWORD } });
  expect(login.status).toBe(200);
  expect(login.body).toEqual({ next: "totp" });
  // 비밀번호만 통과한 세션으로는 admin 불가
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(403);
  expect((await pageFetch(page, "/api/auth/teacher/totp", { method: "POST", body: { code: "000000" } })).status).toBe(401);

  const code = generateSync({ secret });
  const totp = await pageFetch(page, "/api/auth/teacher/totp", { method: "POST", body: { code, trustDevice: true } });
  expect(totp.status).toBe(200);
  const me = await pageFetch(page, "/api/admin/me");
  expect(me.status).toBe(200);
  expect(me.body).toMatchObject({ teacher: { email, role: "owner" } });
  expect(await page.evaluate(() => document.cookie)).toBe("");
  expect((await context.cookies()).map((c) => c.name)).toContain("__Host-classroom_session");
  // "이 기기 기억"을 켠 정식 로그인은 교사 신뢰 표시도 받는다 (__Host- 접두 규칙을 브라우저가 받아들이는지, ADR 0017)
  expect((await context.cookies()).find((c) => c.name === "__Host-classroom_tdev")).toMatchObject({ httpOnly: true, secure: true, path: "/" });

  // 같은 코드를 다시 보내면 거부된다 (새 로그인 → 같은 step의 코드)
  expect((await pageFetch(page, "/api/auth/logout", { method: "POST" })).status).toBe(204);
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(401);
  expect((await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email, password: PASSWORD } })).status).toBe(200);
  expect((await pageFetch(page, "/api/auth/teacher/totp", { method: "POST", body: { code } })).status).toBe(401);
});
