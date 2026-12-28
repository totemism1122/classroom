import { expect, test } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext } from "./support/admin";
import { exclusiveClock, serverClockNow, setServerClock } from "./support/clock";
import { ASSESSMENT_TITLE, loginStudent, openGrid, pendingDump, readEntry, saveState, seedSheetCourse, type SheetSeed } from "./support/sheets";

// 이슈 166(ADR 0027): 수행평가 과제별 마감. 학생이 남은 시간을 보고, 정각에 잠기며, 마감에 거부된 기기 보관분은 남았다가 교사가 연장하면 보낸다.
// 서버 시계는 시험 시계(ADR 0025)다. 시간표는 두지 않아 탭은 늘 열려 있고 마감만 본다. 학년도는 다른 spec과 겹치지 않게 2085를 쓴다.

test.describe.configure({ timeout: 240_000 });
exclusiveClock(test);

const YEAR = 2085;
const NAME_CELL = "1번째 행 이름";
const MONDAY = { at: "2027-04-12T10:00:00+09:00" };

test.beforeEach(async ({}, info) => setServerClock(info, MONDAY));

async function setDue(seed: SheetSeed, at: Date): Promise<void> {
  const db = createTestDb();
  try {
    await db.sheetTemplate.update({ where: { id: seed.assessmentId }, data: { dueAt: at } });
  } finally {
    await db.$disconnect();
  }
}
const serverData = async (seed: SheetSeed) => JSON.stringify((await readEntry(seed.assessmentId, seed.students[0].id))?.dataJson ?? "");

test("마감까지 남은 시간이 보이고, 정각에 잠기며, 거부된 입력은 기기에 남았다가 연장하면 저장된다", async ({ page, context, browser, baseURL }, info) => {
  const seed = await seedSheetCourse(1, YEAR);
  await setDue(seed, new Date(serverClockNow(info).getTime() + 45_000));
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await page.goto(`/courses/${seed.courseId}/assessment`);
  await expect(page.getByTestId("sheet-item").filter({ hasText: ASSESSMENT_TITLE }).getByTestId("deadline")).toContainText("마감 4월 12일 10:00 · 남은 시간");
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await expect(page.getByTestId("deadline")).toContainText("남은 시간");
  await page.getByLabel(NAME_CELL, { exact: true }).fill("마감 전에 쓴 값");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });

  // 연결이 끊긴 채 마감이 지난다: 화면이 정각에 잠기고, 다시 연결하면 서버가 거부해 기기에만 남는다
  await context.setOffline(true);
  await page.getByLabel(NAME_CELL, { exact: true }).fill("보내지 못한 값");
  await expect(page.getByTestId("deadline-banner")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "제출" })).toBeDisabled();
  await context.setOffline(false);
  await expect(saveState(page)).toContainText("마감이 지나 서버에 저장되지 않았습니다", { timeout: 30_000 });
  expect(await serverData(seed)).toContain("마감 전에 쓴 값");
  expect(await serverData(seed)).not.toContain("보내지 못한 값");

  // 새로 고쳐도 초안은 기기에 남고 보내지 않는다
  await page.reload();
  await expect(page.getByTestId("deadline-banner")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toHaveValue("보내지 못한 값");
  expect(await pendingDump(page)).toContain("보내지 못한 값");
  expect(await serverData(seed)).not.toContain("보내지 못한 값");

  // 교사가 이 학생만 연장한다
  const teacherContext = await newGuestContext(browser, baseURL!, info);
  const teacher = await teacherContext.newPage();
  await loginAsTeacher(teacher, seed.teacher);
  await teacher.goto(`/admin/courses/${seed.courseId}/templates/${seed.assessmentId}/entries`);
  await expect(teacher.getByTestId("extension-help")).toContainText("반 전체의 AI 질문이 막힙니다");
  await teacher.getByRole("button", { name: /마감 연장$/ }).click();
  await teacher.getByLabel(/연장 시각$/).fill("2027-04-12T11:00");
  await teacher.getByRole("button", { name: "저장", exact: true }).click();
  await expect(teacher.getByTestId("entry-due")).toContainText("2027-04-12 11:00");
  await teacherContext.close();

  await expect(page.getByLabel(NAME_CELL, { exact: true })).toBeEnabled({ timeout: 90_000 });
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 30_000 });
  await expect.poll(() => serverData(seed), { timeout: 20_000 }).toContain("보내지 못한 값");
});

test("거부된 뒤 서버 내용이 달라졌으면 올리기·버리기를 고른다. 교사는 템플릿에서 마감을 정한다", async ({ page, context, browser, baseURL }, info) => {
  const seed = await seedSheetCourse(1, YEAR);
  const teacherContext = await newGuestContext(browser, baseURL!, info);
  const teacher = await teacherContext.newPage();
  await loginAsTeacher(teacher, seed.teacher);
  await teacher.goto(`/admin/courses/${seed.courseId}/templates/${seed.assessmentId}`);
  await teacher.getByLabel("마감 날짜·시각(한국 시각)").fill("2027-04-12T10:01");
  await teacher.getByRole("button", { name: "마감 저장" }).click();
  await expect(teacher.getByTestId("deadline-card")).toContainText("지금 마감: 2027-04-12 10:01");
  await teacherContext.close();

  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.getByLabel(NAME_CELL, { exact: true }).fill("처음 값");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });
  await context.setOffline(true);
  await page.getByLabel(NAME_CELL, { exact: true }).fill("이 기기 값");
  await expect(page.getByTestId("deadline-banner")).toBeVisible({ timeout: 90_000 });

  await context.setOffline(false);
  await expect(saveState(page)).toContainText("마감이 지나 서버에 저장되지 않았습니다", { timeout: 30_000 });

  // 그 사이 다른 기기가 저장한 것처럼 서버 내용과 버전이 바뀌고, 연장된다
  const db = createTestDb();
  try {
    await db.sheetEntry.updateMany({ where: { templateId: seed.assessmentId }, data: { dataJson: { rows: [{ id: "r1", cells: { name: "다른 기기 값" } }] }, version: { increment: 1 } } });
    await db.sheetDueExtension.create({ data: { templateId: seed.assessmentId, studentId: seed.students[0].id, untilAt: new Date("2027-04-12T02:00:00Z") } });
  } finally {
    await db.$disconnect();
  }
  const choice = page.getByTestId("pending-choice");
  await expect(choice).toBeVisible({ timeout: 90_000 });
  expect(await serverData(seed)).toContain("다른 기기 값");
  page.once("dialog", (dialog) => void dialog.accept());
  await choice.getByRole("button", { name: "버리기" }).click();
  await expect(choice).toHaveCount(0);
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toHaveValue("다른 기기 값");
  expect(await serverData(seed)).toContain("다른 기기 값");
});
