import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { addStudentsTo, createCourseFor, ensureSchoolYear } from "./support/fixtures";
import { ASSESSMENT_TITLE, loginStudent, openGrid, pendingKeys, readEntry, saveState, seedSheetCourse, purgeDay } from "./support/sheets";

// 이슈 232: 반을 옮긴 학생의 기기에 남은 글은 새 반 화면에서 보고 복사할 수 있다. 서버에 대신 저장하지 않는다.
test.describe.configure({ timeout: 120_000 });

const cell = (page: Page, row: number, label: string) => page.getByLabel(`${row}번째 행 ${label}`, { exact: true });
const TEXT = "옮기기 전에 오프라인으로 쓴 글";

test("오프라인으로 쓴 뒤 반을 옮기면 새 반 화면에서 그 글을 보고 복사할 수 있고, 같은 기기의 다른 학생에게는 보이지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  const target = await createCourseFor(seed.teacher.id, await ensureSchoolYear(2088), { classNo: 2 });
  const [other] = await addStudentsTo(target.id, [2]);
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });

  const blockWrites = (url: URL) => /\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/.test(url.pathname);
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.route(blockWrites, (route) => (route.request().method() === "GET" ? route.continue() : route.abort("internetdisconnected")));
  await cell(page, 1, "이름").fill(TEXT);
  await cell(page, 1, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.waitForURL("**/login");
  expect(dialogs.join()).toContain("반을 옮기면");
  await page.unroute(blockWrites);

  const db = createTestDb();
  try {
    await db.student.update({ where: { id: student.id }, data: { courseId: target.id } });
  } finally {
    await db.$disconnect();
  }

  await loginStudent(page, student.code, target.id);
  const moved = page.getByTestId("moved-drafts");
  await expect(moved.getByRole("textbox")).toHaveValue(TEXT);
  await expect(moved).toContainText(ASSESSMENT_TITLE);
  await expect(moved).toContainText("저장됐는지 확인하지 못한 글입니다.");
  await expect(moved).toContainText(`${purgeDay()}부터 지워질 수 있습니다`);
  await expect(moved).toContainText("이름");
  await moved.getByRole("button", { name: "복사" }).click();
  await expect(moved.getByRole("listitem").getByRole("status")).toContainText("복사");
  expect(await readEntry(seed.assessmentId, student.id)).toBeNull(); // 대신 저장하지 않는다

  // 새 반에서 로그아웃할 때는 '다시 보낸다'고 하지 않는다
  dialogs.length = 0;
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.waitForURL("**/login");
  expect(dialogs).toEqual([]);

  await loginStudent(page, other.code, target.id);
  await expect(page.getByRole("button", { name: "로그아웃" })).toBeVisible();
  await expect(page.getByTestId("moved-drafts")).toHaveCount(0);
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.waitForURL("**/login");

  await loginStudent(page, student.code, target.id);
  await expect(moved.getByRole("textbox")).toHaveValue(TEXT);
  dialogs.length = 0;
  await moved.getByRole("button", { name: "닫기" }).click();
  await expect(moved).toHaveCount(0);
  expect(dialogs.join()).toContain("원래 반으로 돌아가도 보낼 수 없습니다");
  await expect.poll(() => pendingKeys(page)).toEqual([]);
});

test("사진·체크처럼 보여 줄 글이 없어도 옮긴 반 화면에서 알린다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  const target = await createCourseFor(seed.teacher.id, await ensureSchoolYear(2088), { classNo: 2 });
  page.on("dialog", (dialog) => void dialog.accept());
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.route(/\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/, (route) => (route.request().method() === "GET" ? route.continue() : route.abort("internetdisconnected")));
  await cell(page, 1, "확인").check();
  await cell(page, 1, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.waitForURL("**/login");

  const db = createTestDb();
  try {
    await db.student.update({ where: { id: student.id }, data: { courseId: target.id } });
  } finally {
    await db.$disconnect();
  }

  await loginStudent(page, student.code, target.id);
  await expect(page.getByTestId("moved-drafts")).toContainText("사진, 체크 표시, 고른 문항이 저장됐는지 확인하지 못했습니다.");
});
