import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext } from "./support/admin";
import { exclusiveClock, serverClockNow, setServerClock } from "./support/clock";
import { ASSESSMENT_TITLE, holdUploads, loginStudent, openGrid, pendingDump, readEntry, saveState, seedSheetCourse, uploadAndClose, type SheetSeed } from "./support/sheets";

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

for (const pick of ["올리기", "버리기"] as const) test(`거부된 뒤 서버 내용이 달라졌으면 ${pick}를 고른다. 교사는 템플릿에서 마감을 정한다`, async ({ page, context, browser, baseURL }, info) => {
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
  await expect(saveState(page)).toContainText("올리기·버리기를 골라 주세요");
  await expect(page.getByRole("button", { name: "다시 시도" })).toHaveCount(0);
  expect(await serverData(seed)).toContain("다른 기기 값");
  if (pick === "버리기") page.once("dialog", (dialog) => void dialog.accept());
  await choice.getByRole("button", { name: pick }).click();
  await expect(choice).toHaveCount(0);
  const kept = pick === "올리기" ? "이 기기 값" : "다른 기기 값";
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toHaveValue(kept);
  await expect.poll(() => serverData(seed), { timeout: 20_000 }).toContain(kept);
});

// 이슈 224: 두 탭이 같은 보관분을 함께 보내면 한쪽은 409·버전 차이를 본다. 서버에 이미 같은 글이 있으면 묻지 않고 보관분을 지운다.
test("거부된 글을 두 탭이 함께 보내도 올리기·버리기를 묻지 않고 보관분이 남지 않는다", async ({ page, context }, info) => {
  const seed = await seedSheetCourse(1, YEAR);
  await setDue(seed, new Date(serverClockNow(info).getTime() + 45_000));
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.getByLabel(NAME_CELL, { exact: true }).fill("처음 값");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });
  await context.setOffline(true);
  await page.getByLabel(NAME_CELL, { exact: true }).fill("내 글");
  await expect(page.getByTestId("deadline-banner")).toBeVisible({ timeout: 90_000 });
  await context.setOffline(false);
  await expect(saveState(page)).toContainText("마감이 지나 서버에 저장되지 않았습니다", { timeout: 30_000 });

  // 로그인이 끝난 사이 연장되고, 다른 탭에서 다시 로그인한다(이 탭은 새로 고쳐지고 두 탭이 같은 보관분을 보낸다)
  await context.clearCookies();
  const db = createTestDb();
  try {
    await db.sheetDueExtension.create({ data: { templateId: seed.assessmentId, studentId: seed.students[0].id, untilAt: new Date("2027-04-12T02:00:00Z") } });
  } finally {
    await db.$disconnect();
  }
  const other = await context.newPage();
  await loginStudent(other, seed.students[0].code, seed.courseId);
  await openGrid(other, seed.courseId, "assessment", seed.assessmentId);

  // 한 탭이 보관분을 이어받아 올리고, 다른 탭은 그 탭이 끝낼 때까지 기다렸다가 「저장됨」이 된다
  for (const tab of [page, other]) {
    await expect(saveState(tab)).toHaveAttribute("data-state", "saved", { timeout: 30_000 });
    await expect(tab.getByTestId("pending-choice")).toHaveCount(0);
  }
  expect(await serverData(seed)).toContain("내 글");
  await expect.poll(() => pendingDump(other), { timeout: 20_000 }).not.toContain("내 글");
  for (const tab of [page, other]) {
    await tab.reload();
    await expect(tab.getByLabel(NAME_CELL, { exact: true })).toHaveValue("내 글", { timeout: 30_000 });
  }
});

test("마감이 지난 제출은 연장 시각을 함께 정해야 재작성이 허용되고, 오류는 창 안에 보인다", async ({ browser, baseURL }, info) => {
  const seed = await seedSheetCourse(1, YEAR);
  await setDue(seed, new Date("2027-04-12T00:00:00Z")); // 한국 09:00, 지금은 10:00
  const db = createTestDb();
  let entryId: string;
  try {
    const at = new Date("2027-04-11T23:00:00Z");
    const entry = await db.sheetEntry.create({
      data: { templateId: seed.assessmentId, studentId: seed.students[0].id, status: "submitted", dataJson: { rows: [{ id: "r1", cells: { name: "낸 값" } }] }, lastSavedAt: at, submittedAt: at },
    });
    entryId = entry.id;
  } finally {
    await db.$disconnect();
  }
  const context = await newGuestContext(browser, baseURL!, info);
  const teacher = await context.newPage();
  await loginAsTeacher(teacher, seed.teacher);
  await teacher.goto(`/admin/courses/${seed.courseId}/templates/${seed.assessmentId}/entries/${entryId}`);
  await teacher.getByRole("button", { name: "재작성 허용" }).click();
  const dialog = teacher.getByRole("dialog");
  await expect(dialog.getByTestId("reopen-due")).toContainText("2027-04-12 09:00");
  await dialog.getByRole("button", { name: "재작성 허용" }).click();
  await dialog.getByLabel("연장 시각").fill("2027-04-12T09:30");
  await dialog.getByRole("button", { name: "재작성 허용" }).click();
  await expect(dialog.getByTestId("reopen-error")).toContainText("아직 오지 않은 시각");
  await dialog.getByLabel("연장 시각").fill("2027-04-12T11:00");
  await dialog.getByRole("button", { name: "재작성 허용" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(teacher.getByTestId("panel-message")).toContainText("재작성을 허용했습니다");
  expect((await readEntry(seed.assessmentId, seed.students[0].id))?.status).toBe("draft");
  await context.close();
});

test("올리는 중에 마감이 지나면 제출은 잠겨 확인창이 없고, 늦게 닿은 사진은 마감 때문에 거절됐다고 알린다", async ({ page }, info) => {
  const seed = await seedSheetCourse(1, YEAR);
  await setDue(seed, new Date(serverClockNow(info).getTime() + 45_000));
  const release = await holdUploads(page);
  const asked: string[] = [];
  page.on("dialog", (d) => {
    asked.push(d.message());
    void d.dismiss();
  });
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.getByLabel(NAME_CELL, { exact: true }).fill("마감 전에 쓴 값");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });
  await uploadAndClose(page, readFileSync(join(import.meta.dirname, "..", "fixtures", "files", "sample.png")));

  await expect(page.getByTestId("deadline-banner")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("button", { name: "제출" })).toBeDisabled();
  expect(await release()).toBe(423);
  await expect(page.getByTestId("submit-message")).toContainText("a.png 사진을 올리지 못했습니다. 과제 마감이 지났습니다.");
  expect(asked).toEqual([]);
  expect(await serverData(seed)).not.toContain("photo");
});
