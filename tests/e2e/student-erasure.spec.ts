import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import ExcelJS from "exceljs";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext, tryStudentLogin } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { hydrated } from "./support/sheets";

// 이슈 189(ADR 0028): 학생의 "내 작성 자료" 내려받기와 교사의 비활성화 → 확인 입력 → 영구 삭제 → 로그인 불가.
// iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
test.describe.configure({ timeout: 120_000 });

const YEAR = 2085;
const schema = { version: 1, mode: "portfolio", layout: "rows", rowMode: "fixed", rowCount: 1, columns: [{ key: "memo", label: "소감", type: "text" }] };

test("학생이 내 작성 자료를 받고, 교사가 비활성화한 뒤 확인 입력으로 지우면 로그인할 수 없다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  const db = createTestDb();
  let studentId: string;
  try {
    studentId = (await db.student.findFirstOrThrow({ where: { courseId: course.id }, select: { id: true } })).id;
    const template = await db.sheetTemplate.create({ data: { courseId: course.id, title: "삭제 시험 표", mode: "portfolio", schemaJson: schema, published: true } });
    await db.sheetEntry.create({ data: { templateId: template.id, studentId, status: "draft", dataJson: { rows: [{ id: "r1", cells: { memo: "내가 쓴 소감" } }] }, lastSavedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }

  const mine = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(mine.ok).toBe(true);
  const download = mine.page.getByRole("link", { name: "내 작성 자료 내려받기" });
  await expect(download).toHaveAttribute("aria-disabled", "false");
  await expect(mine.page.getByText("공용 기기에서는 내려받은 파일을 지우세요")).toBeVisible();
  expect((await download.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const [file] = await Promise.all([mine.page.waitForEvent("download"), download.click()]);
  expect(file.suggestedFilename().normalize("NFC")).toMatch(/^내작성자료.*\.xlsx$/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load((await readFile(await file.path())) as never);
  expect(book.worksheets.map((s) => s.name)).toEqual(["안내", "삭제 시험 표"]);
  // 사진이 없으면 zip은 파일 대신 이유를 보인다
  await mine.page.getByRole("link", { name: "내 작성 사진 내려받기" }).click();
  await expect(mine.page.getByRole("alert").filter({ hasText: "내려받을 사진이 없습니다" })).toBeVisible();
  await mine.close();

  const context = await newGuestContext(browser, baseURL!, testInfo);
  const admin = await context.newPage();
  await loginAsTeacher(admin, teacher);
  await admin.goto(`/admin/courses/${course.id}/students`);
  await hydrated(admin);
  await expect(admin.getByRole("button", { name: "1번 자료 삭제" })).toHaveCount(0); // 활성 학생은 먼저 비활성화
  await admin.getByRole("button", { name: "1번 비활성화" }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "비활성화" }).click();
  await admin.getByRole("button", { name: "1번 자료 삭제" }).click();
  const dialog = admin.getByRole("dialog");
  await expect(dialog.getByTestId("erase-counts")).toContainText("작성한 표 1건");
  const confirm = dialog.getByRole("button", { name: "영구 삭제" });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("textbox").fill(student.name ? `1 ${student.name}` : "1");
  await confirm.click();
  await expect(admin.getByTestId("erased-note")).toContainText(studentId);
  await expect(admin.getByTestId("student-row")).toHaveCount(0);
  await context.close();

  const gone = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(gone.ok).toBe(false);
  await gone.close();
});
