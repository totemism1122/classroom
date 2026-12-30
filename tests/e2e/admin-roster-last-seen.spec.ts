import { expect, test } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { createTestDb } from "../db/helpers";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 교사 명단의 마지막 접속 시각(이슈 309). iPad·크롬북 둘 다.

test("명단에 마지막 접속 시각이나 기록 없음을 보이고, 오래 접속하지 않은 순서로 볼 수 있다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(2094));
  const db = createTestDb();
  try {
    for (const [number, lastSeenAt] of [[1, "2026-12-03T01:00:00Z"], [2, null], [3, "2026-12-01T01:00:00Z"]] as const) {
      const student = await db.student.create({ data: { courseId: course.id, number, codeHash: `e2e-seen-${crypto.randomUUID()}`, codeIssuedAt: new Date() } });
      if (lastSeenAt) await db.session.create({ data: { studentId: student.id, tokenHash: `e2e-seen-${crypto.randomUUID()}`, lastSeenAt: new Date(lastSeenAt), expiresAt: new Date(lastSeenAt) } });
    }
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/students`);

  const rows = page.getByTestId("student-row");
  await expect(rows.nth(0)).toContainText("약 2026");
  await expect(rows.nth(1)).toContainText("최근 접속 기록 없음");

  const sort = page.getByRole("button", { name: "마지막 접속" });
  await sort.click();
  await expect(rows.locator("td:first-child")).toHaveText(["2", "3", "1"]);
  await sort.click();
  await expect(rows.locator("td:first-child")).toHaveText(["1", "2", "3"]);

  // 열이 늘어도 화면이 가로로 넘치지 않는다
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
