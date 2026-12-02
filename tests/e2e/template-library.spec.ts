import { expect, test, type Locator } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { expectSaved, loginStudent, openGrid, readEntry, seedProblems } from "./support/sheets";

// 이슈 113: 행별 문항 미리 지정(ADR 0022 결정 T)과 템플릿 공유 라이브러리. iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
test.describe.configure({ timeout: 180_000 });

const YEAR = 2085; // 다른 spec이 쓰는 학년도와 겹치지 않는 값
const TITLE = "문항 지정 수행평가";

const schema = (presets?: Record<string, string>) => ({
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "ref", label: "문항", type: "problem_ref", ...(presets ? { presets } : {}) },
    { key: "attempt", label: "풀이", type: "text" },
  ],
});

async function expectTouch(locator: Locator): Promise<void> {
  expect((await locator.boundingBox())!.height).toBeGreaterThanOrEqual(44);
}

test("교사가 편집기에서 행마다 문항을 지정하면 학생은 그 문항을 펼쳐 보고(바꿀 수 없음), 비공개 문항은 '비공개 문항'으로 보인다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  const problems = await seedProblems(course.id);
  const db = createTestDb();
  let template: { id: string };
  let studentId: string;
  try {
    template = await db.sheetTemplate.create({ data: { courseId: course.id, title: TITLE, mode: "assessment", schemaJson: schema() } });
    studentId = (await db.student.findFirstOrThrow({ where: { courseId: course.id, number: student.number } })).id;
  } finally {
    await db.$disconnect();
  }

  // 교사: 문항 열 카드에서 1행 = 공개 문항, 2행 = 비공개 문항을 고른다
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/templates/${template.id}`);
  await expect(page.getByRole("heading", { name: TITLE, level: 1 })).toBeVisible();
  const section = page.getByTestId("preset-section");
  await section.getByText("행별 문항 미리 지정").click();
  await expect(section.getByTestId("preset-row")).toHaveCount(2);
  await expect(section.getByTestId("preset-row").first()).toContainText("학생이 고름");

  const pick = section.getByRole("button", { name: "문항 1번째 행 문항 고르기" });
  await expectTouch(pick);
  await pick.click();
  const dialog = page.getByTestId("preset-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("소단원").selectOption(problems.unitId);
  await expect(dialog.getByRole("listitem")).toHaveCount(3); // 비공개 문항도 목록에 있다
  await expectTouch(dialog.getByRole("button", { name: "하 1번 이 문항으로 지정" }));
  await dialog.getByRole("button", { name: "하 1번 이 문항으로 지정" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(section.getByTestId("preset-row").first()).toContainText("1-1 다항식 · 하 · 하 문항 본문");

  await section.getByRole("button", { name: "문항 2번째 행 문항 고르기" }).click();
  await dialog.getByLabel("소단원").selectOption(problems.unitId);
  await dialog.getByRole("button", { name: "하 2번 이 문항으로 지정" }).click();
  await expect(section.getByTestId("preset-row").nth(1)).toContainText("(비공개)");

  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다");
  await page.getByRole("button", { name: "게시", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("학생에게 게시했습니다");

  // 학생: 1행은 지정 문항(고르기 버튼 없음, 펼쳐 보기만), 2행은 '비공개 문항'
  const context = await newGuestContext(browser, baseURL!, testInfo);
  const studentPage = await context.newPage();
  try {
    await loginStudent(studentPage, student.code, course.id);
    await openGrid(studentPage, course.id, "assessment", template.id);
    const first = studentPage.locator('[data-preset="true"]').first();
    await expect(first).toContainText("1-1 다항식 · 하 · 하 문항 본문");
    await expect(studentPage.getByRole("button", { name: /1번째 행 문항 \(문항 고르기 창 열기\)/ })).toHaveCount(0);
    await expect(studentPage.getByRole("button", { name: /2번째 행 문항 \(문항 고르기 창 열기\)/ })).toHaveCount(0);
    await expect(studentPage.locator('[data-preset="true"]').nth(1)).toContainText("비공개 문항");
    await expect(studentPage.getByRole("button", { name: "2번째 행 문항 펼쳐 보기" })).toHaveCount(0);
    expect(await studentPage.content()).not.toContain("비공개 문항 본문");

    await studentPage.getByRole("button", { name: "1번째 행 문항 펼쳐 보기" }).click();
    const problemDialog = studentPage.getByTestId("problem-dialog");
    await expect(problemDialog).toBeVisible();
    await expect(studentPage.getByTestId("problem-body")).toContainText("하 문항 본문");
    await expect(studentPage.getByLabel("소단원")).toHaveCount(0); // 그 문항 하나만
    await studentPage.getByRole("button", { name: "닫기", exact: true }).click();
    await expect(problemDialog).toHaveCount(0);

    // 풀이를 쓰면 저장되고 지정 문항은 data_json에 들어가지 않는다
    await studentPage.getByLabel("1번째 행 풀이", { exact: true }).fill("내 풀이");
    await studentPage.getByLabel("1번째 행 풀이", { exact: true }).blur();
    await expectSaved(studentPage);
    expect((await readEntry(template.id, studentId))!.dataJson).toEqual({ rows: [{ id: "r1", cells: { attempt: "내 풀이" } }] });
    await studentPage.reload();
    await expect(studentPage.locator('[data-preset="true"]').first()).toContainText("1-1 다항식 · 하 · 하 문항 본문");
  } finally {
    await context.close();
  }
});

test("다른 교사가 라이브러리에서 템플릿을 미리보고 내 강좌로 복사하면 편집기가 열리고 지정 문항은 내 강좌의 비공개 사본이다", async ({ page }) => {
  const teacher1 = await createTeacherAccount("active");
  const teacher2 = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(YEAR);
  const course1 = await createCourseFor(teacher1.id, yearId);
  const course2 = await createCourseFor(teacher2.id, yearId);
  const problems = await seedProblems(course1.id);
  const title = `${TITLE} ${crypto.randomUUID().slice(0, 6)}`;
  const db = createTestDb();
  let sourceId: string;
  try {
    sourceId = (await db.sheetTemplate.create({ data: { courseId: course1.id, title, mode: "assessment", schemaJson: schema({ r1: problems.lowId, r2: problems.midId }) } })).id;
  } finally {
    await db.$disconnect();
  }

  await loginAsTeacher(page, teacher2);
  await page.goto("/admin/library?kind=templates");
  const row = page.getByRole("row", { name: new RegExp(title) });
  await expect(row).toContainText(teacher1.email);
  await expectTouch(row.getByRole("link", { name: `${title} 미리보기` }));
  await row.getByRole("link", { name: `${title} 미리보기` }).click();
  await page.waitForURL(/\/admin\/library\/templates\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  await expect(page.getByTestId("library-column")).toHaveCount(2);
  await expect(page.getByTestId("library-preset")).toHaveCount(2);
  await expect(page.getByTestId("library-preset").first()).toContainText("하 문항 본문");
  await expect(page.getByRole("button", { name: /삭제|수정|지우기/ })).toHaveCount(0);

  // 내 강좌로 복사하면 내 강좌의 편집기로 간다
  const form = page.getByRole("form", { name: "템플릿 복사" });
  const copy = form.getByRole("button", { name: "내 강좌로 복사" });
  await expect(copy).toBeDisabled();
  await form.getByLabel("복사해 넣을 내 강좌").selectOption({ label: `${YEAR}학년도 ${course2.subject} 1학년 1반` });
  await expectTouch(copy);
  await copy.click();
  await page.waitForURL(new RegExp(`/admin/courses/${course2.id}/templates/[0-9a-f-]{36}$`));
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  await expect(page.getByTestId("template-status")).toContainText("저장된 버전 1 · 비공개");

  // 편집기에서 지정 문항은 내 강좌의 사본(비공개)이다
  const section = page.getByTestId("preset-section");
  await section.getByText("행별 문항 미리 지정").click();
  await expect(section.getByTestId("preset-row").first()).toContainText("하 문항 본문");
  await expect(section.getByTestId("preset-row").first()).toContainText("(비공개)");
  await expect(section.getByTestId("preset-row").nth(1)).toContainText("중 문항 본문");

  const check = createTestDb();
  try {
    const copied = await check.sheetTemplate.findFirstOrThrow({ where: { courseId: course2.id, title } });
    expect(copied.copiedFromId).toBe(sourceId);
    const presets = (copied.schemaJson as { columns: { presets?: Record<string, string> }[] }).columns[0].presets!;
    const rows = await check.problem.findMany({ where: { id: { in: Object.values(presets) } }, include: { unit: true } });
    expect(rows).toHaveLength(2);
    expect(rows.every((p) => p.unit.courseId === course2.id && !p.published)).toBe(true);
    expect(Object.values(presets)).not.toContain(problems.lowId);
  } finally {
    await check.$disconnect();
  }
});
