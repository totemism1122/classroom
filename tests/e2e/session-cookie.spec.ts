import { expect, test } from "@playwright/test";
import { db } from "@/lib/db";
import { createSession, SESSION_COOKIE } from "@/modules/auth/session";

// ADR 0011: Secure 세션 쿠키가 실제 브라우저(WebKit·Chromium)의 페이지 fetch에 실리는지 확인한다.
// ctx.cookies()·ctx.request에는 쿠키가 보여도 페이지 요청에는 안 실리는 경우가 있어(http://localhost의 WebKit),
// 반드시 page.evaluate 안의 fetch로 본다. E2E는 TLS 프록시 뒤의 https로 돌아간다.

const studentId = () => {
  const id = process.env.E2E_STUDENT_ID;
  if (!id) throw new Error("E2E_STUDENT_ID가 없습니다. tests/e2e/support/global-setup.ts가 실행되지 않았습니다.");
  return id;
};

test.afterAll(async () => {
  await db.$disconnect();
});

async function fetchMe(page: import("@playwright/test").Page) {
  return page.evaluate(async () => {
    const res = await fetch("/api/me");
    return { status: res.status, type: res.headers.get("content-type"), body: (await res.json()) as unknown };
  });
}

test("쿠키가 없으면 401 {error:{code,message}}", async ({ page }) => {
  await page.goto("/");
  const res = await fetchMe(page);
  expect(res.status).toBe(401);
  expect(res.body).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
});

test("위조한 Secure 쿠키도 401 형식이 같다", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: SESSION_COOKIE, value: "forged-token", url: baseURL!, secure: true, httpOnly: true, sameSite: "Lax" }]);
  await page.goto("/");
  const res = await fetchMe(page);
  expect(res.status).toBe(401);
  expect(res.body).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
});

test("Secure 세션 쿠키가 페이지 fetch에 실려 /api/me가 본인 정보를 돌려준다", async ({ page, context, baseURL }) => {
  const { token } = await createSession({ studentId: studentId() });
  await context.addCookies([{ name: SESSION_COOKIE, value: token, url: baseURL!, secure: true, httpOnly: true, sameSite: "Lax" }]);
  await page.goto("/");

  const res = await fetchMe(page);
  expect(res.status).toBe(200);
  expect(res.type).toContain("application/json");
  expect(res.body).toMatchObject({ student: { number: 7, name: "시험학생", course: { subject: "수학", grade: 1, classNo: 1 } } });
  expect(JSON.stringify(res.body)).not.toMatch(/code_?hash/i);

  // HttpOnly: 페이지 스크립트에서는 쿠키가 보이지 않는다
  expect(await page.evaluate(() => document.cookie)).not.toContain(SESSION_COOKIE);
});
