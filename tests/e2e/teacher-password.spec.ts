import { expect, test, type Page } from "@playwright/test";
import { loginAsTeacher, newGuestContext } from "./support/admin";
import { createTeacherAccount } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";

// 교사가 스스로 비밀번호 바꾸기 (이슈 225, ADR 0033).

const NEW_PASSWORD = "e2e-Changed-Password-77";

async function fill(page: Page, current: string, next: string, confirm = next) {
  await page.getByLabel("지금 비밀번호").fill(current);
  await page.getByLabel("새 비밀번호", { exact: true }).fill(next);
  await page.getByLabel("새 비밀번호 확인").fill(confirm);
  await page.getByRole("button", { name: "비밀번호 바꾸기" }).click();
}

test("내 계정에서 비밀번호를 바꾸면 이 화면은 이어지고 다른 기기는 로그아웃된다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const other = await newGuestContext(browser, baseURL!, testInfo);
  const otherPage = await other.newPage();
  await loginAsTeacher(otherPage, teacher);
  await loginAsTeacher(page, teacher);

  // 좁은 화면에서는 레일이지만 링크 이름은 남는다
  await page.locator("#app-sidebar").getByRole("link", { name: "내 계정", exact: true }).click();
  await expect(page.getByRole("heading", { name: "내 계정", level: 1 })).toBeVisible();
  await expect(page.getByLabel("지금 비밀번호")).toHaveAttribute("autocomplete", "current-password");
  await expect(page.getByLabel("새 비밀번호", { exact: true })).toHaveAttribute("autocomplete", "new-password");
  await expect(page.getByLabel("새 비밀번호 확인")).toHaveAttribute("autocomplete", "new-password");

  const message = page.getByTestId("panel-message");
  await fill(page, teacher.password, NEW_PASSWORD, `${NEW_PASSWORD}x`);
  await expect(message).toHaveText("새 비밀번호 확인이 일치하지 않습니다.");
  await fill(page, "wrong-Password-0000", NEW_PASSWORD);
  await expect(message).toHaveText("지금 비밀번호가 맞지 않습니다.");
  await fill(page, teacher.password, NEW_PASSWORD);
  await expect(message).toContainText("비밀번호를 바꿨습니다.");
  await expect(page.getByLabel("지금 비밀번호")).toHaveValue("");

  expect((await pageFetch(page, "/api/admin/me")).status).toBe(200);
  expect((await pageFetch(otherPage, "/api/admin/me")).status).toBe(401);
  await otherPage.goto("/admin/account");
  await otherPage.waitForURL(/\/admin\/login/);
  await loginAsTeacher(otherPage, { ...teacher, password: NEW_PASSWORD });
  await other.close();
});
