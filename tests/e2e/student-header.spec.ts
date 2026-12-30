import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginStudent, openGrid, seedSheetCourse } from "./support/sheets";

// 이슈 288: 번호와 이름은 학생 화면 상단에 늘 보인다(공용 기기에서 다른 학생 계정인 것을 알아차리게).
const WIDTHS = [375, 768, 1024, 1366];
const LONG_NAME = "아주아주긴이름을가진학생의이름이계속이어진다";
const badge = (page: Page) => page.getByTestId("student-badge");

async function rename(studentId: string, name: string | null) {
  const db = createTestDb();
  try {
    await db.student.update({ where: { id: studentId }, data: { name } });
  } finally {
    await db.$disconnect();
  }
}

test("상단에 번호와 이름이 보이고, 상단 높이와 표·제출 위치는 그대로다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  const student = seed.students[0];
  await rename(student.id, LONG_NAME);
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 700 });
    await expect(badge(page)).toBeInViewport();
    const number = badge(page).getByText(`${student.number}번`, { exact: true });
    expect(await number.evaluate((el) => el.scrollWidth <= el.clientWidth), `번호, 폭 ${width}`).toBe(true);
    const name = badge(page).getByText(LONG_NAME);
    expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth), `긴 이름은 줄인다, 폭 ${width}`).toBe(true);
    const top = (await page.getByRole("banner").boundingBox())!;
    const own = (await badge(page).boundingBox())!;
    expect(top.height, `상단 높이, 폭 ${width}`).toBe(48);
    expect(own.x + own.width, `화면 안, 폭 ${width}`).toBeLessThanOrEqual(width);
    const title = (await page.getByRole("banner").getByText(/학년 .*반/).boundingBox())!;
    expect(title.x + title.width, `제목과 겹치지 않는다, 폭 ${width}`).toBeLessThanOrEqual(own.x);

    // 상단의 번호·이름이 없을 때(전 화면)와 표·「제출」·제목의 자리가 같다
    const positions = async () =>
      Promise.all(
        [page.getByRole("banner"), page.getByRole("heading", { level: 1 }), page.getByRole("button", { name: "제출" }), page.getByTestId("sheet-scroll")].map(async (l) => {
          const b = (await l.boundingBox())!;
          return [b.y, b.height];
        }),
      );
    const shown = await positions();
    await badge(page).evaluate((el) => (el.style.display = "none"));
    expect(await positions(), `자리, 폭 ${width}`).toEqual(shown);
    await badge(page).evaluate((el) => (el.style.display = ""));
  }
  // 낭독기는 메뉴 아래의 같은 번호·이름을 다시 읽지 않는다
  await expect(page.locator("aside p[aria-hidden]")).toContainText(`${student.number}번`);
  // 767 이하에서 메뉴 서랍을 열면 상단은 inert라, 그동안은 메뉴 아래의 것을 읽는다(이슈 292)
  await page.setViewportSize({ width: 375, height: 700 });
  await page.getByRole("button", { name: "메뉴", exact: true }).click();
  await expect(page.locator("aside p[aria-hidden]")).toHaveCount(0);
});

test("이름이 없으면 번호만 보이고, 로그인 화면과 /privacy에는 없다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  const student = seed.students[0];
  await rename(student.id, null);
  await page.goto("/login");
  await expect(page.getByLabel("개별 코드")).toBeVisible();
  await expect(badge(page)).toHaveCount(0);
  await loginStudent(page, student.code, seed.courseId);
  await expect(badge(page)).toHaveText(`${student.number}번`);
  await page.goto("/privacy");
  await expect(badge(page)).toHaveCount(0);
});
