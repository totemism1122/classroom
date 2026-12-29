import { expect, test, type Page } from "@playwright/test";
import { loginStudent, openGrid, seedSheetCourse } from "./support/sheets";

// 이슈 271: iPad Safari는 16px 미만 입력칸에 초점이 가면 화면을 확대한다. 실제로 그려진 글자 크기를 본다.
const tooSmall = (page: Page) =>
  page.locator("input, select, textarea").evaluateAll((els) =>
    els
      .filter((el) => !["checkbox", "radio", "file", "hidden"].includes((el as HTMLInputElement).type) && el.getClientRects().length > 0)
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
      .map((el) => `${el.getAttribute("aria-label") ?? el.id} ${getComputedStyle(el).fontSize}`),
  );

test("로그인·표·긴 글 창의 입력칸은 글자가 16px 이상이고 행 높이는 44px이다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  await page.goto("/login");
  await expect(page.getByLabel("개별 코드")).toBeVisible();
  expect(await tooSmall(page)).toEqual([]);

  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  const name = page.getByLabel("1번째 행 이름", { exact: true });
  await expect(name).toBeVisible();
  expect(await tooSmall(page)).toEqual([]);
  expect((await page.locator("tbody tr").first().boundingBox())!.height).toBeLessThanOrEqual(46);

  await page.getByRole("button", { name: "1번째 행 소감 (긴 글 편집창 열기)" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await tooSmall(page)).toEqual([]);
});
