import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { expectSaved, loginStudent, openGrid, pendingDump, seedSheetCourse } from "./support/sheets";

// 이슈 282: 수업 중에 세션이 끝나면(재발급·다른 곳의 조치) 화면이 조용히 멈추지 않고 다시 로그인하라고 알린다. 쓰던 글은 이 기기에 남는다.
test.describe.configure({ timeout: 120_000 });

const notice = (page: Page) => page.getByTestId("login-ended");

async function endSessions(studentId: string) {
  const db = createTestDb();
  try {
    await db.session.updateMany({ where: { studentId }, data: { revokedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
}
/** 화면의 시간 확인(30초 주기)을 당긴다. */
const ask = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));

test("표 화면: 아무것도 쓰지 않고 있어도 알리고, 그 뒤에 쓴 글은 이 기기에 남는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.getByLabel("1번째 행 이름", { exact: true }).fill("끝나기 전");
  await expectSaved(page);
  await expect(notice(page)).toHaveCount(0);

  await endSessions(student.id);
  await ask(page);
  await expect(notice(page)).toContainText("로그인이 끝났습니다. 다시 로그인해 주세요.");
  await expect(notice(page).getByRole("link", { name: "로그인 화면으로" })).toHaveAttribute("href", "/login");

  await page.getByLabel("1번째 행 이름", { exact: true }).fill("끝난 뒤에 쓴 글");
  await page.getByLabel("1번째 행 이름", { exact: true }).blur();
  await expect.poll(() => pendingDump(page)).toContain("끝난 뒤에 쓴 글");
  await notice(page).getByRole("link", { name: "로그인 화면으로" }).click();
  await expect(page).toHaveURL(/\/login/);
});

test("강좌 홈에서도 알린다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await expect(page.getByTestId("access-assessment")).toBeVisible();
  await endSessions(student.id);
  await ask(page);
  await expect(notice(page)).toBeVisible();
});
