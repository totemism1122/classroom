import { expect, test, type Page } from "@playwright/test";

// 실제 브라우저(WebKit·Chromium)가 https에서 로그인 응답의 Set-Cookie를 저장하고 이후 요청에 싣는지 확인한다(ADR 0011, 0012).
// 코드 평문은 globalSetup이 이 테스트 프로세스의 환경변수에만 둔다.

const studentCode = () => {
  const code = process.env.E2E_STUDENT_CODE;
  if (!code) throw new Error("E2E_STUDENT_CODE가 없습니다. tests/e2e/support/global-setup.ts가 실행되지 않았습니다.");
  return code;
};

async function post(page: Page, path: string, body?: unknown) {
  return page.evaluate(
    async ({ path, body }) => {
      const res = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null };
    },
    { path, body },
  );
}

const fetchMe = (page: Page) =>
  page.evaluate(async () => {
    const res = await fetch("/api/me");
    return { status: res.status, body: (await res.json()) as unknown };
  });

test("로그인 응답의 Set-Cookie로 /api/me가 200이고, 로그아웃하면 401이다", async ({ page, context }) => {
  await page.goto("/");
  expect((await fetchMe(page)).status).toBe(401);

  const login = await post(page, "/api/auth/student", { code: studentCode().toLowerCase() }); // 소문자 입력도 통과
  expect(login.status).toBe(200);
  expect(login.body).toEqual({ courseId: expect.any(String) });

  const me = await fetchMe(page);
  expect(me.status).toBe(200);
  expect(me.body).toMatchObject({ student: { number: 7, name: "시험학생" } });

  // 두 쿠키 모두 HttpOnly라 페이지 스크립트에는 보이지 않는다
  expect(await page.evaluate(() => document.cookie)).toBe("");
  const names = (await context.cookies()).map((c) => c.name);
  expect(names).toEqual(expect.arrayContaining(["__Host-classroom_session", "__Host-classroom_did"]));

  expect((await post(page, "/api/auth/logout")).status).toBe(204);
  expect((await fetchMe(page)).status).toBe(401);
});

test("틀린 코드는 401 invalid_code이고 세션을 만들지 않는다", async ({ page, context }) => {
  await page.goto("/");
  const res = await post(page, "/api/auth/student", { code: "ZZZZ2222" });
  expect(res.status).toBe(401);
  expect(res.body).toEqual({ error: { code: "invalid_code", message: expect.any(String) } });
  expect((await fetchMe(page)).status).toBe(401);
  expect((await context.cookies()).map((c) => c.name)).not.toContain("__Host-classroom_session");
});
