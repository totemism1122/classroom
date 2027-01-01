import { expect, test } from "@playwright/test";

test("홈을 열면 classroom 로그인 화면이 보인다", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("classroom", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "학생 로그인" })).toBeVisible();
});
