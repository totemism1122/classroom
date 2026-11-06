import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { createTeacherAccount } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";

// 교사 화면 E2E (이슈 #8, ADR 0014, 0021): 이메일·비밀번호 한 번으로 admin 홈, 그리고 초대된 교사의 첫 로그인(새 비밀번호 설정).
// 두 번째 단계는 없다. 로그인 폼은 한 장이라 #78의 "비밀번호 다음 단계 입력란을 기다리는" 대기 자체가 없다.

// 비밀번호 확인을 여러 번 거치는 시험이라 기본 30초가 빠듯하다.
test.describe.configure({ timeout: 90_000 });

const SESSION = "__Host-classroom_session";
const TRUST = "__Host-classroom_tdev";
const NEW_PASSWORD = "e2e-New-Password-42";

const loginError = (page: Page) => page.locator("#login-error");

/** "이 기기 기억" 체크박스는 기본 해제이고 터치 대상이 크며, 안내 문구는 비밀번호를 생략하는 것처럼 읽히지 않는다 (ADR 0017, 0021) */
async function expectTrustCheckbox(page: Page) {
  const checkbox = page.getByLabel("이 기기 기억");
  await expect(checkbox).toBeVisible();
  await expect(checkbox).not.toBeChecked();
  await expect(page.getByText("학교 공용 PC에서는 선택하지 마세요.")).toBeVisible();
  await expect(page.getByText("비밀번호는 매번 입력해야 합니다.")).toBeVisible();
  const target = await checkbox.evaluate((el) => el.closest("label")!.getBoundingClientRect().height);
  expect(target).toBeGreaterThanOrEqual(44);
}

async function submitCredentials(page: Page, email: string, password: string) {
  await page.goto("/admin/login");
  await page.getByLabel("이메일").fill(email);
  await page.getByLabel("비밀번호").fill(password);
  await page.getByRole("button", { name: "로그인" }).click();
}

test("이메일·비밀번호만 입력하면 admin 홈에 들어간다 (입력란은 이메일·비밀번호 둘뿐이다)", async ({ page, context }) => {
  const teacher = await createTeacherAccount("active");

  await page.goto("/admin/login");
  await expect(page.getByRole("heading", { name: "교사 로그인" })).toBeVisible();
  await expect(page.locator("input:not([type=checkbox])")).toHaveCount(2); // 이메일, 비밀번호
  await expectTrustCheckbox(page);

  await submitCredentials(page, teacher.email, "wrong-password-xyz");
  await expect(loginError(page)).toHaveText("이메일 또는 비밀번호를 확인해 주세요.");
  await expect(loginError(page)).toHaveAttribute("role", "alert");
  // 오류가 나면 초점이 비밀번호 입력란으로 가고 잘못됐음을 알린다
  await expect(page.getByLabel("비밀번호")).toBeFocused();
  await expect(page.getByLabel("비밀번호")).toHaveAttribute("aria-invalid", "true");
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(401);

  await page.getByLabel("비밀번호").fill(teacher.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await page.waitForURL(/\/admin$/);
  await expect(page.getByRole("heading", { name: "관리자 홈" })).toBeVisible();
  await expect(page.getByText(teacher.email).first()).toBeVisible();
  expect((await context.cookies()).map((c) => c.name)).toContain(SESSION);
  // "이 기기 기억"을 켜지 않았으므로 신뢰 표시는 없다
  expect((await context.cookies()).map((c) => c.name)).not.toContain(TRUST);
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(200);

  // 로그아웃하면 보호 페이지는 다시 교사 로그인으로 보낸다
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.waitForURL(/\/admin\/login$/);
  await page.goto("/admin");
  await page.waitForURL(/\/admin\/login$/);
});

test("이 기기 기억을 켜고 로그인하면 신뢰 표시 쿠키가 생기고, 다음 로그인에서 켜지 않으면 그 쿠키가 지워진다", async ({ page, context }) => {
  const teacher = await createTeacherAccount("active");
  await page.goto("/admin/login");
  await page.getByLabel("이메일").fill(teacher.email);
  await page.getByLabel("비밀번호").fill(teacher.password);
  await page.getByLabel("이 기기 기억").check();
  await page.getByRole("button", { name: "로그인" }).click();
  await page.waitForURL(/\/admin$/);
  const mark = (await context.cookies()).find((c) => c.name === TRUST);
  expect(mark).toMatchObject({ httpOnly: true, secure: true, path: "/" });
  expect(mark!.value.split(".")[1]).toBeTruthy();

  // 로그아웃은 표시를 지우지 않는다. 같은 브라우저에서 다시 로그인하되 켜지 않으면 같은 교사의 표시를 지운다.
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.waitForURL(/\/admin\/login$/);
  expect((await context.cookies()).map((c) => c.name)).toContain(TRUST);
  await submitCredentials(page, teacher.email, teacher.password);
  await page.waitForURL(/\/admin$/);
  expect((await context.cookies()).map((c) => c.name)).not.toContain(TRUST);
});

test("로그인하지 않았거나 학생·교사 구분이 다르면 보호 페이지에서 로그인으로 간다", async ({ page }) => {
  await page.goto("/admin");
  await page.waitForURL(/\/admin\/login$/);

  const teacher = await createTeacherAccount("active");
  await submitCredentials(page, teacher.email, teacher.password);
  await page.waitForURL(/\/admin$/);

  // 교사 세션으로는 학생 화면에 들어갈 수 없다
  await page.goto(`/courses/${process.env.E2E_COURSE_ID}`);
  await page.waitForURL(/\/login$/);
});

test("초대된 교사: 임시 비밀번호 → 새 비밀번호 설정 → admin 홈", async ({ page, context, baseURL }) => {
  const teacher = await createTeacherAccount("invited");
  const origin = new URL(baseURL!).origin;
  const foreign: string[] = [];
  page.on("request", (request) => {
    if (!request.url().startsWith(origin) && !request.url().startsWith("data:") && !request.url().startsWith("blob:")) foreign.push(request.url());
  });

  await submitCredentials(page, teacher.email, teacher.password);

  // 새 비밀번호 설정 화면: 정책 안내와 입력란 둘(새 비밀번호, 확인)뿐이다
  await expect(page.getByRole("form", { name: "새 비밀번호 설정" })).toBeVisible();
  await expect(page.getByText("12자 이상이어야 하고, 받은 임시 비밀번호와 달라야 합니다.")).toBeVisible();
  await expectTrustCheckbox(page);
  await expect(page.locator("input:not([type=checkbox])")).toHaveCount(2);
  // 교체 전에는 교사 API도 화면도 열리지 않는다
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(403);
  await page.goto("/admin");
  await page.waitForURL(/\/admin\/login$/);
  await submitCredentials(page, teacher.email, teacher.password);
  await expect(page.getByRole("form", { name: "새 비밀번호 설정" })).toBeVisible();

  // 화면에서 먼저 막는 정책 위반
  await page.getByLabel("새 비밀번호", { exact: true }).fill("short-pw");
  await page.getByLabel("새 비밀번호 확인").fill("short-pw");
  await page.getByRole("button", { name: "비밀번호 변경" }).click();
  await expect(loginError(page)).toContainText("12자 이상");
  await page.getByLabel("새 비밀번호", { exact: true }).fill(teacher.password);
  await page.getByLabel("새 비밀번호 확인").fill(teacher.password);
  await page.getByRole("button", { name: "비밀번호 변경" }).click();
  await expect(loginError(page)).toContainText("임시 비밀번호와 달라야");
  await page.getByLabel("새 비밀번호", { exact: true }).fill(NEW_PASSWORD);
  await page.getByLabel("새 비밀번호 확인").fill(`${NEW_PASSWORD}x`);
  await page.getByRole("button", { name: "비밀번호 변경" }).click();
  await expect(loginError(page)).toContainText("일치하지");
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(403);

  await page.getByLabel("새 비밀번호 확인").fill(NEW_PASSWORD);
  await page.getByLabel("이 기기 기억").check();
  await page.getByRole("button", { name: "비밀번호 변경" }).click();
  await page.waitForURL(/\/admin$/);
  await expect(page.getByRole("heading", { name: "관리자 홈" })).toBeVisible();
  expect((await context.cookies()).map((c) => c.name)).toContain(SESSION);
  expect((await context.cookies()).map((c) => c.name)).toContain(TRUST);
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(200);

  // 비밀번호는 브라우저 저장소에 남지 않고, 외부 주소로 나간 요청도 없다
  const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  expect(stored).not.toContain(NEW_PASSWORD);
  expect(stored).not.toContain(teacher.password);
  expect(foreign).toEqual([]);

  // 임시 비밀번호는 더 이상 통하지 않는다
  const reused = await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email: teacher.email, password: teacher.password } });
  expect(reused.status).toBe(401);
});

test("교체 화면에서 10분 세션이 끝났다면 401을 받아 로그인 단계로 돌아가고 안내가 나온다", async ({ page }) => {
  const teacher = await createTeacherAccount("invited");
  await submitCredentials(page, teacher.email, teacher.password);
  await expect(page.getByRole("form", { name: "새 비밀번호 설정" })).toBeVisible();
  const db = createTestDb(); // 10분이 지난 것과 같게 만료 시각을 과거로 돌린다
  try {
    await db.session.updateMany({ where: { teacherId: teacher.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  } finally {
    await db.$disconnect();
  }
  await page.getByLabel("새 비밀번호", { exact: true }).fill(NEW_PASSWORD);
  await page.getByLabel("새 비밀번호 확인").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "비밀번호 변경" }).click();
  await expect(loginError(page)).toContainText("처음부터 다시");
  await expect(page.getByLabel("이메일")).toBeVisible();
});

test("자바스크립트 없이(하이드레이션 전) Enter로 제출해도 주소에 이메일·비밀번호가 남지 않는다", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    await page.goto("/admin/login");
    const form = page.locator("form");
    await expect(form).toHaveAttribute("method", "post"); // 혹시 제출돼도 본문으로 간다
    await expect(page.getByRole("button", { name: "로그인" })).toBeDisabled(); // 하이드레이션 전에는 제출 버튼이 막혀 있다
    await page.getByLabel("이메일").fill("someone@example.test");
    await page.getByLabel("비밀번호").fill("secret-password-value");
    await page.getByLabel("비밀번호").press("Enter");
    await page.waitForTimeout(1000);
    expect(page.url()).toBe(new URL("/admin/login", baseURL).toString());
    expect(page.url()).not.toMatch(/email|password|secret/);

    // 학생 로그인 화면은 서버 HTML에 입력 폼 자체가 없다(코드 입력란은 remember 확인 뒤 클라이언트에서만 나온다)
    await page.goto("/login");
    await expect(page.locator("form")).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("임시 비밀번호로 로그인만 한(교체 전) 세션으로 /admin을 열면 교사 로그인으로 보낸다", async ({ page }) => {
  const teacher = await createTeacherAccount("invited");
  await page.goto("/admin/login");
  const first = await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email: teacher.email, password: teacher.password } });
  expect(first.status).toBe(200);
  expect(first.body).toEqual({ next: "password" });
  await page.goto("/admin");
  await page.waitForURL(/\/admin\/login$/);
  await expect(page.getByLabel("이메일")).toBeVisible();
});
