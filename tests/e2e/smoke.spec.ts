import { expect, test } from "@playwright/test";

test("홈에 classroom 제목이 보인다", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "classroom" })).toBeVisible();
});
