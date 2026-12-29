import { expect, test } from "@playwright/test";
import { hydrated, watchViolations } from "./support/csp-watch";
import { createStudent } from "./support/fixtures";

// 개인정보 처리 안내(/privacy, 이슈 185): 로그인 없이 열리고, 로그인 화면과 학생 강좌 홈에서 갈 수 있으며, CSP 위반이 없다.

test.describe.configure({ timeout: 60_000 });

const LINK = "개인정보 처리 안내";

const fitsWidth = () => document.documentElement.scrollWidth <= document.documentElement.clientWidth;

test("로그인하지 않고 로그인 화면에서 열고, 키보드로 돌아온다", async ({ page }) => {
  const violations = await watchViolations(page);
  await page.goto("/login");
  const link = page.getByRole("link", { name: LINK });
  await expect(link).toBeVisible();
  expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await link.click();
  await expect(page.getByRole("heading", { level: 1, name: LINK })).toBeVisible();
  await expect(page).toHaveURL(/\/privacy$/);
  await hydrated(page);
  const back = page.getByRole("link", { name: "수업 사이트로 돌아가기" });
  await back.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "학생 로그인" })).toBeVisible();
  expect(await violations()).toEqual([]);
});

test("바로 열어도 200이고 CSP가 붙으며, 글자를 두 배로 키워도 가로로 넘치지 않고 인쇄에서도 내용이 보인다", async ({ page }) => {
  const violations = await watchViolations(page);
  const response = await page.goto("/privacy");
  expect(response!.status()).toBe(200);
  expect(response!.headers()["content-security-policy"]).toContain("nonce-");
  await hydrated(page);
  expect(await page.evaluate(fitsWidth)).toBe(true);
  expect(await violations()).toEqual([]);

  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  expect(await page.evaluate(fitsWidth)).toBe(true);

  await page.emulateMedia({ media: "print" });
  await expect(page.getByRole("link", { name: "수업 사이트로 돌아가기" })).toBeHidden();
  await expect(page.getByRole("heading", { name: "지우기와 백업" })).toBeVisible();
});

test("로그인한 학생은 강좌 홈에서 열고, 돌아가면 다시 강좌 홈이다", async ({ page }) => {
  const student = await createStudent();
  const violations = await watchViolations(page);
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(student.code);
  await page.waitForURL(`**/courses/${student.courseId}`);
  await page.getByRole("link", { name: LINK }).click();
  await expect(page.getByRole("heading", { level: 1, name: LINK })).toBeVisible();
  await page.getByRole("link", { name: "수업 사이트로 돌아가기" }).click();
  await page.waitForURL(`**/courses/${student.courseId}?notice=signed-in`); // 로그인한 학생은 /login이 강좌 홈으로 보낸다
  expect(await violations()).toEqual([]);
});
