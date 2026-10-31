import { expect, test, type Page } from "@playwright/test";
import { generateSync } from "otplib";
import { createTeacherAccount } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";

// 교사 화면 E2E (이슈 #8, ADR 0014): 이메일·비밀번호 → TOTP → admin 홈, 그리고 초대된 교사의 첫 로그인 설정.
// TOTP 코드는 시험이 만든 고정 비밀(otplib)로 계산한다. 첫 로그인 설정에서는 화면에 표시된 수동 입력 키로 계산한다.

// 비밀번호 확인과 TOTP를 여러 번 거치는 시험이라 기본 30초가 빠듯하다.
test.describe.configure({ timeout: 90_000 });

const SESSION = "__Host-classroom_session";
const TRUST = "__Host-classroom_tdev";
const NEW_PASSWORD = "e2e-New-Password-42";

const loginError = (page: Page) => page.locator("#login-error");

/** "이 기기 기억" 체크박스는 기본 해제이고 코드 입력란보다 위에 있으며 안내 문구가 있다 (ADR 0017) */
async function expectTrustCheckboxAboveCode(page: Page, codeLabel: RegExp) {
  const checkbox = page.getByLabel("이 기기 기억");
  await expect(checkbox).toBeVisible();
  await expect(checkbox).not.toBeChecked();
  await expect(page.getByText("학교 공용 PC에서는 선택하지 마세요.")).toBeVisible();
  const box = (await checkbox.boundingBox())!;
  const code = (await page.getByLabel(codeLabel).boundingBox())!;
  expect(box.y).toBeLessThan(code.y);
  const target = await checkbox.evaluate((el) => el.closest("label")!.getBoundingClientRect().height);
  expect(target).toBeGreaterThanOrEqual(44);
}

async function submitCredentials(page: Page, email: string, password: string) {
  await page.goto("/admin/login");
  await page.getByLabel("이메일").fill(email);
  await page.getByLabel("비밀번호").fill(password);
  await page.getByRole("button", { name: "다음" }).click();
}

test("이메일·비밀번호 다음에 TOTP 6자리를 입력하면 admin 홈에 들어간다", async ({ page, context }) => {
  const teacher = await createTeacherAccount("active");

  await submitCredentials(page, teacher.email, "wrong-password-xyz");
  await expect(loginError(page)).toHaveText("이메일 또는 비밀번호를 확인해 주세요.");
  await expect(loginError(page)).toHaveAttribute("role", "alert");
  // 오류가 나면 초점이 비밀번호 입력란으로 가고 잘못됐음을 알린다
  await expect(page.getByLabel("비밀번호")).toBeFocused();
  await expect(page.getByLabel("비밀번호")).toHaveAttribute("aria-invalid", "true");

  await page.getByLabel("비밀번호").fill(teacher.password);
  await page.getByRole("button", { name: "다음" }).click();
  await expect(page.getByRole("heading", { name: "교사 로그인" })).toBeVisible();
  await expect(page.getByLabel(/인증 코드/)).toBeVisible();
  await expectTrustCheckboxAboveCode(page, /인증 코드/);
  // 비밀번호만 통과한 세션으로는 아직 admin이 아니다
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(403);

  await page.getByLabel(/인증 코드/).fill("000000");
  await page.getByRole("button", { name: "로그인" }).click();
  await expect(loginError(page)).toHaveText("인증 코드를 다시 확인해 주세요.");
  await expect(page.getByLabel(/인증 코드/)).toBeFocused();
  await expect(page.getByLabel(/인증 코드/)).toHaveAttribute("aria-invalid", "true");

  await page.getByLabel(/인증 코드/).fill(generateSync({ secret: teacher.totpSecret! }));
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
  await submitCredentials(page, teacher.email, teacher.password);
  await page.getByLabel("이 기기 기억").check();
  await page.getByLabel(/인증 코드/).fill(generateSync({ secret: teacher.totpSecret! }));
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
  await expect(page.getByLabel("이 기기 기억")).not.toBeChecked();
  // 같은 step의 코드는 다시 쓸 수 없으므로 다음 step의 코드를 쓴다 (서버는 ±1 step을 받는다)
  await page.getByLabel(/인증 코드/).fill(generateSync({ secret: teacher.totpSecret!, epoch: Math.floor(Date.now() / 1000) + 30 }));
  await page.getByRole("button", { name: "로그인" }).click();
  await page.waitForURL(/\/admin$/);
  expect((await context.cookies()).map((c) => c.name)).not.toContain(TRUST);
});

test("로그인하지 않았거나 학생·교사 구분이 다르면 보호 페이지에서 로그인으로 간다", async ({ page }) => {
  await page.goto("/admin");
  await page.waitForURL(/\/admin\/login$/);

  const teacher = await createTeacherAccount("active");
  await submitCredentials(page, teacher.email, teacher.password);
  await page.getByLabel(/인증 코드/).fill(generateSync({ secret: teacher.totpSecret! }));
  await page.getByRole("button", { name: "로그인" }).click();
  await page.waitForURL(/\/admin$/);

  // 교사 세션으로는 학생 화면에 들어갈 수 없다
  await page.goto(`/courses/${process.env.E2E_COURSE_ID}`);
  await page.waitForURL(/\/login$/);
});

test("초대된 교사: 임시 비밀번호 → 새 비밀번호·인증 앱 등록 → admin 홈", async ({ page, context, baseURL }) => {
  const teacher = await createTeacherAccount("invited");
  const origin = new URL(baseURL!).origin;
  const foreign: string[] = [];
  page.on("request", (request) => {
    if (!request.url().startsWith(origin) && !request.url().startsWith("data:") && !request.url().startsWith("blob:")) foreign.push(request.url());
  });

  await submitCredentials(page, teacher.email, teacher.password);

  // 첫 로그인 설정 화면: 정책 안내, QR, 수동 입력 키
  await expect(page.getByRole("form", { name: "첫 로그인 설정" })).toBeVisible();
  await expect(page.getByText("12자 이상이어야 하고, 받은 임시 비밀번호와 달라야 합니다.")).toBeVisible();
  await expectTrustCheckboxAboveCode(page, /인증 앱에 표시된/);
  await expect(page.getByRole("img", { name: "인증 앱 등록용 QR 코드" })).toBeVisible();
  const grouped = (await page.getByTestId("manual-key").textContent()) ?? "";
  const secret = grouped.replace(/\s+/g, "");
  expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
  // 설정 전에는 정식 세션이 아니다
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(403);

  // 화면에서 먼저 막는 정책 위반
  await page.getByLabel("새 비밀번호", { exact: true }).fill("short-pw");
  await page.getByLabel("새 비밀번호 확인").fill("short-pw");
  await page.getByLabel(/인증 앱에 표시된/).fill("123456");
  await page.getByRole("button", { name: "설정 완료" }).click();
  await expect(loginError(page)).toContainText("12자 이상");
  await page.getByLabel("새 비밀번호", { exact: true }).fill(teacher.password);
  await page.getByLabel("새 비밀번호 확인").fill(teacher.password);
  await page.getByRole("button", { name: "설정 완료" }).click();
  await expect(loginError(page)).toContainText("임시 비밀번호와 달라야");
  await page.getByLabel("새 비밀번호", { exact: true }).fill(NEW_PASSWORD);
  await page.getByLabel("새 비밀번호 확인").fill(`${NEW_PASSWORD}x`);
  await page.getByRole("button", { name: "설정 완료" }).click();
  await expect(loginError(page)).toContainText("일치하지");

  // 인증 코드가 틀리면 서버가 거부한다
  await page.getByLabel("새 비밀번호 확인").fill(NEW_PASSWORD);
  await page.getByLabel(/인증 앱에 표시된/).fill("000000");
  await page.getByRole("button", { name: "설정 완료" }).click();
  await expect(loginError(page)).toHaveText("인증 코드를 다시 확인해 주세요.");

  await page.getByLabel("이 기기 기억").check();
  await page.getByLabel(/인증 앱에 표시된/).fill(generateSync({ secret }));
  await page.getByRole("button", { name: "설정 완료" }).click();
  await page.waitForURL(/\/admin$/);
  await expect(page.getByRole("heading", { name: "관리자 홈" })).toBeVisible();
  expect((await context.cookies()).map((c) => c.name)).toContain(SESSION);
  expect((await context.cookies()).map((c) => c.name)).toContain(TRUST);
  expect((await pageFetch(page, "/api/admin/me")).status).toBe(200);

  // TOTP 비밀과 URI는 브라우저 저장소에 남지 않고, 외부 주소로 나간 요청도 없다
  const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  expect(stored).not.toContain(secret);
  expect(stored).not.toContain("otpauth");
  expect(foreign).toEqual([]);

  // 임시 비밀번호는 더 이상 통하지 않는다
  const reused = await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email: teacher.email, password: teacher.password } });
  expect(reused.status).toBe(401);
});

test("자바스크립트 없이(하이드레이션 전) Enter로 제출해도 주소에 이메일·비밀번호가 남지 않는다", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true, javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    await page.goto("/admin/login");
    const form = page.locator("form");
    await expect(form).toHaveAttribute("method", "post"); // 혹시 제출돼도 본문으로 간다
    await expect(page.getByRole("button", { name: "다음" })).toBeDisabled(); // 하이드레이션 전에는 제출 버튼이 막혀 있다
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

test("TOTP 전(mfa_pending) 세션으로 /admin을 열면 교사 로그인으로 보낸다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  await page.goto("/admin/login");
  const first = await pageFetch(page, "/api/auth/teacher", { method: "POST", body: { email: teacher.email, password: teacher.password } });
  expect(first.status).toBe(200);
  await page.goto("/admin");
  await page.waitForURL(/\/admin\/login$/);
  await expect(page.getByLabel("이메일")).toBeVisible();
});
