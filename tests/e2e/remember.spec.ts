import { expect, test, type Page } from "@playwright/test";
import { pageFetch } from "./support/page-fetch";

// 실제 브라우저가 remember 쿠키(__Host-, Secure, HttpOnly)를 저장하고, 세션 쿠키가 없을 때 POST /api/auth/remember로
// 세션을 되찾는지 확인한다(ADR 0006, 0013). 코드 평문은 globalSetup이 이 프로세스의 환경변수에만 둔다.

const REMEMBER = "__Host-classroom_remember";
const SESSION = "__Host-classroom_session";

const studentCode = () => {
  const code = process.env.E2E_STUDENT_CODE;
  if (!code) throw new Error("E2E_STUDENT_CODE가 없습니다. tests/e2e/support/global-setup.ts가 실행되지 않았습니다.");
  return code;
};

const post = (page: Page, path: string, body?: unknown) => pageFetch(page, path, { method: "POST", body });
const fetchMe = (page: Page) => pageFetch(page, "/api/me");

test("이 기기 기억: 세션 쿠키가 없어도 remember 쿠키로 세션을 되찾고, 로그아웃하면 remember도 무효다", async ({ page, context, browserName }) => {
  await page.goto("/privacy");
  expect((await post(page, "/api/auth/remember", {})).status).toBe(401); // 쿠키 없음

  const login = await post(page, "/api/auth/student", { code: studentCode(), remember: true });
  expect(login.status).toBe(200);
  expect(login.body).toEqual({ courseId: expect.any(String), remember: true });

  const stored = (await context.cookies()).find((c) => c.name === REMEMBER);
  expect(stored).toMatchObject({ httpOnly: true, secure: true, path: "/" });
  // Playwright WebKit은 Lax 쿠키를 "None"으로 보고하므로 SameSite는 chromium에서만 단언한다. 서버가 보내는 속성은 tests/db/remember.test.ts도 고정한다.
  if (browserName === "chromium") expect(stored!.sameSite).toBe("Lax");
  expect(await page.evaluate(() => document.cookie)).toBe(""); // 페이지 스크립트에는 보이지 않는다
  const firstValue = stored!.value;

  // 세션 쿠키만 지운다(브라우저를 닫았다 연 상황)
  await context.clearCookies({ name: SESSION });
  expect((await fetchMe(page)).status).toBe(401);

  const restored = await post(page, "/api/auth/remember", {});
  expect(restored.status).toBe(200);
  expect(restored.body).toEqual({ courseId: expect.any(String) });
  const me = await fetchMe(page);
  expect(me.status).toBe(200);
  expect(me.body).toMatchObject({ student: { number: 7, name: "시험학생" } });

  // 사용할 때마다 validator가 회전한다
  const rotatedValue = (await context.cookies()).find((c) => c.name === REMEMBER)!.value;
  expect(rotatedValue).not.toBe(firstValue);
  expect(rotatedValue.split(".")[0]).toBe(firstValue.split(".")[0]);

  expect((await post(page, "/api/auth/logout")).status).toBe(204);
  expect((await fetchMe(page)).status).toBe(401);
  expect((await context.cookies()).some((c) => c.name === REMEMBER)).toBe(false);

  // 서버에서도 폐기됐다: 로그아웃 전의 쿠키를 되돌려 놓아도 401
  await context.addCookies([{ ...stored!, sameSite: "Lax", value: rotatedValue }]);
  const again = await post(page, "/api/auth/remember", {});
  expect(again.status).toBe(401);
  expect((await fetchMe(page)).status).toBe(401);
});

test("remember를 요청하지 않으면 쿠키가 없고 /api/auth/remember는 401이다", async ({ page, context }) => {
  await page.goto("/privacy");
  const login = await post(page, "/api/auth/student", { code: studentCode() });
  expect(login.body).toEqual({ courseId: expect.any(String), remember: false });
  expect((await context.cookies()).some((c) => c.name === REMEMBER)).toBe(false);
  await context.clearCookies({ name: SESSION });
  expect((await post(page, "/api/auth/remember", {})).status).toBe(401);
  expect((await post(page, "/api/auth/logout")).status).toBe(204);
});
