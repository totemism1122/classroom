import { expect, test } from "@playwright/test";
import { hashPassword } from "@/modules/auth/password";
import { createTestDb } from "../db/helpers";
import { pageFetch } from "./support/page-fetch";

// 실제 브라우저가 https에서 교사 로그인(이메일·비밀번호 한 단계, ADR 0021)과 비밀번호 교체의 Set-Cookie를 저장·전송하는지 API 경로만 확인한다(화면은 teacher-screens.spec).
// 두 뷰포트 프로젝트가 병렬로 돌므로 프로젝트마다 교사 계정을 따로 만든다(이메일 키 잠금이 서로 영향을 주지 않게).

const PASSWORD = "e2e-Teacher-Password-1";
const TEMP = "e2e-Temp-Password-9";
const NEW_PASSWORD = "e2e-New-Password-42";

async function makeTeacher(email: string, password: string, extra: { mustChangePassword?: boolean } = {}) {
  const db = createTestDb();
  try {
    await db.teacher.deleteMany({ where: { email } });
    await db.teacher.create({
      data: {
        email,
        passwordHash: await hashPassword(password),
        role: "owner",
        ...(extra.mustChangePassword ? { mustChangePassword: true, tempPasswordExpiresAt: new Date(Date.now() + 7 * 24 * 3600_000) } : {}),
      },
    });
  } finally {
    await db.$disconnect();
  }
}

test("교사: 이메일·비밀번호만으로 정식 세션 → 로그아웃", async ({ page, context }, testInfo) => {
  const email = `e2e-login-${testInfo.project.name}@example.test`;
  await makeTeacher(email, PASSWORD);

  await page.goto("/privacy");
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(401);

  const wrong = await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email, password: "wrong-password-xyz" } });
  expect(wrong.status).toBe(401);
  expect(wrong.body).toEqual({ error: { code: "invalid_credentials", message: expect.any(String) } });

  const login = await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email: email.toUpperCase(), password: PASSWORD, trustDevice: true } });
  expect(login.status).toBe(200);
  expect(login.body).toEqual({ next: "admin" });
  const me = await pageFetch(page, "/api/admin/me");
  expect(me.status).toBe(200);
  expect(me.body).toMatchObject({ teacher: { email, role: "owner" } });
  expect(await page.evaluate(() => document.cookie)).toBe("");
  expect((await context.cookies()).map((c) => c.name)).toContain("__Host-classroom_session");
  // "이 기기 기억"을 켠 로그인은 교사 신뢰 표시도 받는다 (__Host- 접두 규칙을 브라우저가 받아들이는지, ADR 0017)
  expect((await context.cookies()).find((c) => c.name === "__Host-classroom_tdev")).toMatchObject({ httpOnly: true, secure: true, path: "/" });

  expect((await pageFetch(page, "/api/auth/logout", { method: "POST" })).status).toBe(204);
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(401);
});

test("임시 비밀번호 교사: 로그인은 되지만 교체 전에는 교사 API가 403 → 비밀번호 교체 → 정식 세션", async ({ page }, testInfo) => {
  const email = `e2e-temp-${testInfo.project.name}@example.test`;
  await makeTeacher(email, TEMP, { mustChangePassword: true });

  await page.goto("/privacy");
  const login = await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email, password: TEMP } });
  expect(login.status).toBe(200);
  expect(login.body).toEqual({ next: "password" });
  // 교체 전에는 교사 화면·API에 들어가지 못한다
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(403);
  expect((await pageFetch(page, "/api/admin/courses")).status).toBe(403);
  // 정책 위반은 400이고 그대로 교체 전이다
  expect((await pageFetch(page, "/api/auth/teacher/password", { method: "POST", body: { newPassword: "short" } })).status).toBe(400);
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(403);

  const changed = await pageFetch(page, "/api/auth/teacher/password", { method: "POST", body: { newPassword: NEW_PASSWORD } });
  expect(changed.status).toBe(200);
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(200);
  // 교체를 마친 교사는 이 라우트를 다시 쓸 수 없다
  expect((await pageFetch(page, "/api/auth/teacher/password", { method: "POST", body: { newPassword: "Another-New-Password-7" } })).status).toBe(403);
});
