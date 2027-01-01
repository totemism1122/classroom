import { expect, test } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { hydrated, watchViolations } from "./support/csp-watch";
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
  await page.goto("/login");
  await hydrated(page);
  const tabs = page.getByRole("navigation", { name: "로그인 종류" });
  await tabs.getByRole("link", { name: "교사" }).click();
  await page.waitForURL(/\/admin\/login$/);
  await expect(page.getByLabel("이메일")).toBeVisible();
  await tabs.getByRole("link", { name: "학생" }).click();
  await page.waitForURL(/\/login$/);
  await expect(page.getByLabel("개별 코드")).toBeVisible();
  expect(await settled()).toEqual([]);
});

test("초대된 교사의 비밀번호 설정 화면에서도 위반이 없다: img-src에 data:가 없어도 된다", async ({ page }) => {
  const settled = await watchViolations(page);
  const teacher = await createTeacherAccount("invited");
  await page.goto("/admin/login");
  await hydrated(page);
  await page.getByLabel("이메일").fill(teacher.email);
  await page.getByLabel("비밀번호").fill(teacher.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(page.getByRole("form", { name: "새 비밀번호 설정" })).toBeVisible();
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
  await page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "수업자료" }).click(); // 띠의 탭 이동이 hydration 뒤 정상 동작한다
  await expect(page).toHaveURL(/\/materials$/);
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
