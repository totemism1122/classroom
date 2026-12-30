import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { hydrated, loginStudent } from "./support/sheets";

// 이슈 111: 교사 열람·채점 — 학생 기록 목록, teacherOnly 열·총점·셀 메모, 채점 완료, 재작성 허용, 학생 화면의 메모와 숨김.
// iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다. 학생 쪽은 별도 브라우저 컨텍스트(다른 기기)다.
test.describe.configure({ timeout: 180_000 });

const YEAR = 2087;
const TITLE = "과학 탐구 보고서";
const OPINION = "교사만 보는 의견 ZXQ";
const NOTE = "이 문장을 더 구체적으로 쓰세요 ZXQ";

const schema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "memo", label: "소감", type: "text", required: true },
    { key: "opinion", label: "교사 의견", type: "text", teacherOnly: true },
    { key: "pt", label: "항목 점수", type: "number", teacherOnly: true, min: 0, max: 10 },
  ],
};

async function seed() {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const students = await addStudentsTo(course.id, [1, 2]);
  const db = createTestDb();
  try {
    const template = await db.sheetTemplate.create({ data: { courseId: course.id, title: TITLE, mode: "assessment", schemaJson: schema, published: true } });
    const rows = await db.student.findMany({ where: { courseId: course.id }, select: { id: true, number: true } });
    const first = rows.find((r) => r.number === 1)!;
    const now = new Date();
    const entry = await db.sheetEntry.create({
      data: { templateId: template.id, studentId: first.id, status: "submitted", dataJson: { rows: [{ id: "r1", cells: { memo: "학생이 쓴 소감" } }, { id: "r2", cells: { memo: "두 번째 소감" } }] }, lastSavedAt: now, submittedAt: now },
    });
    return { teacher, course, students, templateId: template.id, entryId: entry.id, studentId: first.id };
  } finally {
    await db.$disconnect();
  }
}

const cell = (page: Page, row: number, label: string) => page.getByLabel(`${row}번째 행 ${label}`, { exact: true });
const statusLabel = (page: Page) => page.getByTestId("status-label");

test("교사가 점수·의견·메모를 쓰고 채점 완료하면 학생은 메모만 보고(점수·의견은 안 보임), 재작성을 허용하면 메모가 다시 숨겨진다", async ({ page, browser, baseURL }, testInfo) => {
  const s = await seed();
  await loginAsTeacher(page, s.teacher);

  // 템플릿 목록의 진입점 → 학생 기록 목록(제출·미작성)
  await page.goto(`/admin/courses/${s.course.id}/templates`);
  await page.getByRole("link", { name: `${TITLE} 학생 기록` }).click();
  await page.waitForURL(/\/entries$/);
  await hydrated(page);
  await expect(page.getByRole("heading", { name: `${TITLE} 학생 기록` })).toBeVisible();
  const rows = page.getByTestId("entry-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByTestId("entry-label")).toHaveText("제출");
  await expect(rows.nth(1).getByTestId("entry-label")).toHaveText("미작성");
  expect((await rows.nth(0).getByRole("link", { name: /기록 열기/ }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await rows.nth(1).getByRole("button", { name: /기록하기/ }).boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await rows.nth(0).getByRole("link", { name: /기록 열기/ }).click();
  await page.waitForURL(/\/entries\/[0-9a-f-]{36}$/);
  await hydrated(page);
  await expect(page.getByTestId("entry-title")).toContainText("1번");
  await expect(statusLabel(page)).toHaveText("제출");

  // 학생 셀은 읽기 전용(입력창이 없다)이고, 교사 열만 입력한다
  await expect(page.getByText("학생이 쓴 소감")).toBeVisible();
  await expect(cell(page, 1, "소감")).toHaveCount(0);
  await cell(page, 1, "교사 의견").fill(OPINION);
  await cell(page, 1, "항목 점수").fill("8");
  await page.getByLabel("총점", { exact: true }).fill("17.5");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다");
  await expect(statusLabel(page)).toHaveText("제출"); // 점수를 써도 채점 완료가 되지 않는다(결정 A)

  // 셀 메모: 학생 셀 옆 단추 → 창에서 쓰고 저장
  const addNote = page.getByRole("button", { name: "1번째 행 소감 메모 달기" });
  expect((await addNote.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await addNote.click();
  await page.getByRole("textbox", { name: /메모 내용/ }).fill(NOTE);
  await page.getByRole("button", { name: "메모 저장" }).click();
  await expect(page.getByTestId("note-dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "1번째 행 소감 메모 보기·고치기" })).toBeVisible();

  // 채점 완료
  await page.getByRole("button", { name: "채점 완료" }).click();
  await expect(statusLabel(page)).toHaveText("채점 완료");
  await expect(page.getByRole("button", { name: "채점 완료" })).toBeDisabled();

  // 새로고침해도 값이 남아 있다(서버에 저장됨)
  await page.reload();
  await hydrated(page);
  await expect(cell(page, 1, "교사 의견")).toHaveValue(OPINION);
  await expect(page.getByLabel("총점", { exact: true })).toHaveValue("17.5");

  // 학생 화면: 메모는 보이고 점수·의견은 보이지 않는다
  const studentContext = await newGuestContext(browser, baseURL!, testInfo);
  const student = await studentContext.newPage();
  try {
    await loginStudent(student, s.students[0].code, s.course.id);
    await student.goto(`/courses/${s.course.id}/assessment/${s.templateId}`); // 채점 뒤라 제출 단추가 꺼져 있어 openGrid를 쓰지 않는다
    await expect(student.getByTestId("sheet-locked")).toBeVisible();
    await expect(student.getByText("교사 의견")).toHaveCount(0);
    await expect(student.getByText(OPINION)).toHaveCount(0);
    await expect(student.getByText("17.5")).toHaveCount(0);
    const marker = student.getByRole("button", { name: "1번째 행 소감 선생님 메모 읽기" });
    expect((await marker.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await marker.click();
    await expect(student.getByTestId("note-body")).toHaveText(NOTE);
    await student.getByRole("button", { name: "닫기", exact: true }).click();
    expect(await student.content()).not.toContain(OPINION);

    // 재작성 허용: 확인 뒤 학생이 다시 고칠 수 있고 메모는 숨겨진다(결정 D)
    await page.getByRole("button", { name: "재작성 허용" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "재작성 허용" }).click();
    await expect(statusLabel(page)).toHaveText("미제출(임시저장)");
    await student.reload();
    await expect(student.getByTestId("save-status")).toBeVisible();
    await expect(student.getByRole("button", { name: "제출" })).toBeEnabled();
    await expect(student.getByTestId("note-marker")).toHaveCount(0);
    expect(await student.content()).not.toContain(NOTE);
  } finally {
    await studentContext.close();
  }

  // 교사는 재작성 허용 뒤에도 메모와 값을 그대로 본다
  await expect(page.getByRole("button", { name: "1번째 행 소감 메모 보기·고치기" })).toBeVisible();
  await expect(cell(page, 1, "교사 의견")).toHaveValue(OPINION);
});

test("엔트리가 없는 학생은 '기록하기'로 만들어 열고, 이전·다음 학생으로 오가며, 저장하지 않은 변경은 떠날 때 경고한다", async ({ page }) => {
  const s = await seed();
  await loginAsTeacher(page, s.teacher);
  await page.goto(`/admin/courses/${s.course.id}/templates/${s.templateId}/entries`);
  await hydrated(page);
  const second = page.getByTestId("entry-row").nth(1);
  await second.getByRole("button", { name: /기록하기/ }).click();
  await page.waitForURL(/\/entries\/[0-9a-f-]{36}$/);
  await hydrated(page);
  await expect(page.getByTestId("entry-title")).toContainText("2번");
  await expect(statusLabel(page)).toHaveText("미작성");
  // 점수·의견을 써도 미작성으로 남고, 채점 완료는 막혀 있다
  await cell(page, 1, "교사 의견").fill("미리 적어 두는 의견");
  await expect(page.getByText("저장하지 않은 변경이 있습니다.")).toBeVisible();
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다");
  await expect(statusLabel(page)).toHaveText("미작성");
  await expect(page.getByRole("button", { name: "채점 완료" })).toBeDisabled();

  // 이전·다음: 엔트리가 있는 학생 사이(1번 ↔ 2번)
  await expect(page.getByTestId("entry-position")).toHaveText("2 / 2");
  await page.getByRole("link", { name: "이전 학생" }).click();
  await page.waitForURL(new RegExp(`/entries/${s.entryId}$`));
  await expect(page.getByTestId("entry-title")).toContainText("1번");
  await expect(page.getByTestId("entry-position")).toHaveText("1 / 2");

  // 저장하지 않은 변경 + 이동 → 확인 창(거절하면 머문다)
  await hydrated(page);
  await cell(page, 1, "교사 의견").fill("저장하지 않은 의견");
  let asked = "";
  page.once("dialog", (dialog) => {
    asked = dialog.message();
    void dialog.dismiss();
  });
  await page.getByRole("link", { name: "다음 학생" }).click();
  await expect.poll(() => asked).toContain("저장하지 않은");
  await expect(page.getByTestId("entry-title")).toContainText("1번");
});

test("알림이 많아도 알림 목록은 학생 표의 고정 머리글에 가리지 않는다", async ({ page }) => {
  const s = await seed();
  const db = createTestDb();
  try {
    // 표가 화면 오른쪽(알림 목록 자리)까지 닿게 열을 늘린다
    const columns = [...schema.columns, ...Array.from({ length: 8 }, (_, i) => ({ key: `x${i}`, label: `덧붙인 열 ${i + 1}`, type: "text", teacherOnly: true }))];
    await db.sheetTemplate.update({ where: { id: s.templateId }, data: { schemaJson: { ...schema, columns } } });
    await db.notification.createMany({ data: Array.from({ length: 8 }, (_, i) => ({ teacherId: s.teacher.id, courseId: s.course.id, kind: "remember_reuse", body: `알림 ${i + 1}` })) });
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, s.teacher);
  await page.goto(`/admin/courses/${s.course.id}/templates/${s.templateId}/entries/${s.entryId}`);
  await hydrated(page);
  const table = page.getByTestId("teacher-scroll");
  await table.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 250)); // 머리글이 목록 아래쪽 자리에 온다
  await page.getByRole("button", { name: /^알림/ }).click();
  await expect(page.getByTestId("notification-item")).toHaveCount(8);
  const panel = page.locator("#notification-panel");
  const [box, head] = [(await panel.boundingBox())!, (await table.getByRole("columnheader").first().boundingBox())!];
  expect(head.y > box.y && head.y < box.y + box.height, "머리글이 목록과 겹치는 높이다(시험이 비지 않게)").toBe(true);
  const covered = await panel.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const points = [0.05, 0.25, 0.5, 0.75, 0.95].flatMap((x) => Array.from({ length: 40 }, (_, i) => [r.x + r.width * x, r.y + (r.height * (i + 0.5)) / 40]));
    return points.filter(([x, y]) => y < window.innerHeight && !el.contains(document.elementFromPoint(x, y))).length;
  });
  expect(covered, "목록을 덮은 지점 수").toBe(0);
});
