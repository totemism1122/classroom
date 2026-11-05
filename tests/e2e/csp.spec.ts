import { expect, test, type Page } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { createStudent, createTeacherAccount } from "./support/fixtures";

// ADR 0019: CSP는 Next의 src/proxy.ts가 요청마다 한 번만 내보낸다(이슈 #46).
// 확인할 것: 모든 HTML 응답(없는 경로의 404 포함)에 CSP 헤더가 정확히 1개, 페이지는 요청마다 다른 nonce와 모든 <script>에 그 nonce,
// /api/는 nonce 없는 고정 정책, 브라우저가 보고하는 위반 0(그러면서 hydration은 된다).
// iPad(1024×768)와 크롬북(1366×768) 두 프로젝트 모두에서 돈다.

test.describe.configure({ timeout: 90_000 });

const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const nonceOf = (csp: string) => /'nonce-([^']+)'/.exec(csp)?.[1];

/** 응답에서 CSP 헤더를 꺼낸다(개수까지 확인). */
function cspOf(headers: { name: string; value: string }[]): string {
  const values = headers.filter((h) => h.name.toLowerCase() === "content-security-policy");
  expect(values, "Content-Security-Policy 헤더 개수").toHaveLength(1);
  return values[0].value;
}

/**
 * 브라우저의 securitypolicyviolation 이벤트와 CSP 콘솔 오류를 모은다. goto 전에 불러야 문서의 첫 스크립트보다 먼저 리스너가 붙는다.
 * 돌려주는 함수는 네트워크가 잠잠해지고 페이지와 한 번 왕복한 뒤의 모음을 준다(늦게 도착하는 위반을 읽기 전에 놓치지 않으려는 것).
 */
async function watchViolations(page: Page): Promise<() => Promise<string[]>> {
  const found: string[] = [];
  await page.exposeFunction("__reportCspViolation", (detail: string) => found.push(`event: ${detail}`));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __reportCspViolation(d: string): void }).__reportCspViolation(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on("console", (message) => {
    if (/content security policy/i.test(message.text())) found.push(`console: ${message.text()}`);
  });
  return async () => {
    await page.waitForLoadState("networkidle");
    await page.evaluate(() => 0);
    return found;
  };
}

/** React가 문서에 hydration을 끝냈다(= 스크립트가 CSP에 막히지 않고 실행됐다). */
const hydrated = (page: Page) => page.waitForFunction(() => Object.keys(document).some((k) => k.startsWith("__reactContainer")));

const NOT_FOUND = ["/no-such-page", "/favicon.ico"]; // 앱에 favicon 파일이 없어 브라우저가 매번 부르는 경로도 앱의 404 HTML을 받는다
for (const path of ["/", "/login", "/admin/login", ...NOT_FOUND]) {
  test(`${path}: CSP 헤더 1개, 모든 <script>에 같은 nonce, 요청마다 다른 nonce`, async ({ page }) => {
    const response = (await page.goto(path))!;
    expect(response.status()).toBe(NOT_FOUND.includes(path) ? 404 : 200);
    const csp = cspOf(await response.headersArray());
    const nonce = nonceOf(csp);
    expect(nonce, "정책의 nonce").toBeTruthy();
    expect(csp).toContain("'strict-dynamic'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-eval"); // 운영 빌드(E2E는 next build 결과를 띄운다)

    // 서버가 내보낸 HTML 그대로의 <script> 태그. (DOM의 nonce 속성은 파싱 뒤 비워지므로 응답 본문을 본다)
    const tags = (await response.text()).match(/<script\b[^>]*>/g) ?? [];
    expect(tags.length, "<script> 태그").toBeGreaterThan(0);
    for (const tag of tags) expect(tag, "nonce 없는 <script>").toContain(`nonce="${nonce}"`);

    // 두 번째 요청은 다른 nonce를 받는다.
    const second = await page.request.get(path);
    const secondNonce = nonceOf(cspOf(second.headersArray()));
    expect(secondNonce, "두 번째 응답의 nonce").toBeTruthy();
    expect(secondNonce).not.toBe(nonce);
  });

  test(`${path}: 위반 0, hydration 됨`, async ({ page }) => {
    const settled = await watchViolations(page);
    await page.goto(path);
    await hydrated(page);
    expect(await settled()).toEqual([]);
  });
}

test("미리 가져오기 헤더(next-router-prefetch)가 붙은 문서 요청도 CSP를 받는다", async ({ page }) => {
  const res = await page.request.get("/login", { headers: { "next-router-prefetch": "1" } });
  expect(nonceOf(cspOf(res.headersArray()))).toBeTruthy();
});

test("/api/ 응답(JSON, 없는 경로의 404 HTML)은 nonce 없는 고정 정책 하나를 받는다", async ({ page }) => {
  for (const [path, status] of [["/api/health", 200], ["/api/no-such", 404]] as const) {
    const res = await page.request.get(path);
    expect(res.status(), path).toBe(status);
    expect(cspOf(res.headersArray()), path).toBe(API_CSP);
  }
});

test("링크로 이동(RSC 요청 + 청크 동적 로드)해도 위반이 없다", async ({ page }) => {
  const settled = await watchViolations(page);
  await page.goto("/");
  await hydrated(page);
  await page.getByRole("link", { name: "학생 로그인" }).click();
  await page.waitForURL(/\/login$/);
  await expect(page.getByLabel("개별 코드")).toBeVisible();
  await page.goBack();
  await page.getByRole("link", { name: "교사 로그인" }).click();
  await page.waitForURL(/\/admin\/login$/);
  await expect(page.getByLabel("이메일")).toBeVisible();
  expect(await settled()).toEqual([]);
});

test("초대된 교사의 첫 로그인 설정 화면(QR 코드)에서도 위반이 없다: img-src에 data:가 없어도 된다", async ({ page }) => {
  const settled = await watchViolations(page);
  const teacher = await createTeacherAccount("invited");
  await page.goto("/admin/login");
  await hydrated(page);
  await page.getByLabel("이메일").fill(teacher.email);
  await page.getByLabel("비밀번호").fill(teacher.password);
  await page.getByRole("button", { name: "다음" }).click();
  await expect(page.getByRole("img", { name: "인증 앱 등록용 QR 코드" })).toBeVisible();
  expect(await settled()).toEqual([]);
});

test("로그인한 학생 화면(강좌 홈·셸)과 교사 화면에서도 위반이 없다", async ({ page }) => {
  const settled = await watchViolations(page);
  const student = await createStudent();
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(student.code); // 8자가 되면 자동 제출된다
  await page.waitForURL(/\/courses\//);
  const home = await page.goto(page.url());
  cspOf(await home!.headersArray());
  await hydrated(page);
  await page.locator("body").press("["); // 셸의 키 처리기가 hydration 뒤 정상 동작한다
  await expect(page.locator("#app-sidebar")).toHaveCSS("width", "64px");
  expect(await settled()).toEqual([]);

  const owner = await createTeacherAccount("active", "owner");
  await page.context().clearCookies();
  await loginAsTeacher(page, owner);
  for (const path of ["/admin/courses", "/admin/teachers"]) {
    const res = await page.goto(path);
    cspOf(await res!.headersArray());
    await hydrated(page);
    expect(await settled(), path).toEqual([]);
  }
});
