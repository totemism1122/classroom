import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { hydrated } from "./support/sheets";

// 이슈 152: 집계 보기 — 학생×열 표 정렬·필터, teacherOnly 열·총점 일괄 저장, 일부 엔트리 충돌.
// iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
test.describe.configure({ timeout: 180_000 });

const YEAR = 2086;
const TITLE = "집계 시험 표";
const schema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 1,
  columns: [
    { key: "memo", label: "소감", type: "text" },
    { key: "count", label: "횟수", type: "number" },
    { key: "opinion", label: "교사 의견", type: "text", teacherOnly: true },
  ],
};

async function seed() {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  await addStudentsTo(course.id, [1, 2, 3]);
  const db = createTestDb();
  try {
    const template = await db.sheetTemplate.create({ data: { courseId: course.id, title: TITLE, mode: "assessment", schemaJson: schema, published: true } });
    const students = await db.student.findMany({ where: { courseId: course.id }, orderBy: { number: "asc" } });
    const entries: { id: string }[] = [];
    for (const [i, s] of students.entries()) {
      const status = i === 2 ? "draft" : "submitted";
      const now = new Date();
      entries.push(await db.sheetEntry.create({ data: { templateId: template.id, studentId: s.id, status, dataJson: { rows: [{ id: "r1", cells: { memo: ["사과", "배", "포도"][i], ...(i === 1 ? {} : { count: [10, null, 2][i] }) } }] }, lastSavedAt: now, submittedAt: status === "submitted" ? now : null } }));
    }
    return { teacher, course, templateId: template.id, entries };
  } finally {
    await db.$disconnect();
  }
}

const names = (page: Page) => page.getByTestId("aggregate-row").locator("td:nth-child(2)").allInnerTexts();

/** 머리글을 눌러 원하는 방향으로 정렬한다(null은 정렬 없음). */
async function sortBy(page: Page, label: string, direction: "ascending" | "descending" | null) {
  const header = page.getByRole("columnheader", { name: new RegExp(`^${label}`) });
  for (let i = 0; i < 2 && (await header.getAttribute("aria-sort")) !== direction; i++) await header.getByRole("button").click();
  expect(await header.getAttribute("aria-sort")).toBe(direction);
}

test("집계 보기: 정렬·필터, 일괄 점수 저장, 한 학생이 충돌해도 나머지는 저장된다", async ({ page }) => {
  const s = await seed();
  await loginAsTeacher(page, s.teacher);
  await page.goto(`/admin/courses/${s.course.id}/templates/${s.templateId}/entries`);
  await hydrated(page);
  await page.getByTestId("open-aggregate").click();
  await page.waitForURL(/\/entries\/aggregate$/);
  await hydrated(page);
  await expect(page.getByTestId("aggregate-row")).toHaveCount(3);
  expect(await names(page)).toEqual(["학생1", "학생2", "학생3"]);

  // 학생 열은 읽기 전용(입력창 없음), 교사 열·총점만 입력
  await expect(page.getByText("사과")).toBeVisible();
  await expect(page.getByLabel("1번 소감")).toHaveCount(0);

  // 정렬: 소감 열 오름·내림, 이름 내림
  await page.getByRole("button", { name: "이름" }).click();
  await page.getByRole("button", { name: "이름" }).click();
  expect(await names(page)).toEqual(["학생3", "학생2", "학생1"]);
  await expect(page.getByRole("columnheader", { name: /이름/ })).toHaveAttribute("aria-sort", "descending");
  await page.getByRole("button", { name: "소감" }).click();
  expect(await names(page)).toEqual(["학생2", "학생1", "학생3"]); // 배 < 사과 < 포도

  // 숫자 열의 빈 값은 방향과 무관하게 뒤로 간다(0으로 세지 않는다)
  await sortBy(page, "횟수", "ascending");
  expect(await names(page)).toEqual(["학생3", "학생1", "학생2"]);
  await sortBy(page, "횟수", "descending");
  expect(await names(page)).toEqual(["학생1", "학생3", "학생2"]);

  // 필터: 검색, 상태
  await page.getByTestId("aggregate-search").fill("포도");
  await expect(page.getByTestId("aggregate-row")).toHaveCount(1);
  await page.getByTestId("aggregate-search").fill("");
  await page.getByTestId("aggregate-status").selectOption({ label: "미제출(임시저장)" });
  await expect(page.getByTestId("aggregate-row")).toHaveCount(1);
  await page.getByTestId("aggregate-status").selectOption({ label: "전체" });
  await expect(page.getByTestId("aggregate-row")).toHaveCount(3);

  // 정렬을 처음으로(번호) 되돌리기 어려우니 새로 고쳐 번호 순에서 입력
  await page.reload();
  await hydrated(page);
  await page.getByLabel("1번 총점").fill("8");
  await page.getByLabel("1번 1행 교사 의견").fill("좋음");
  await page.getByLabel("2번 총점").fill("6");
  await page.getByLabel("3번 총점").fill("7");
  await expect(page.getByTestId("aggregate-save")).toContainText("3명");

  // 저장하지 않은 입력이 있으면 이동 전에 확인 창이 뜨고, 거절하면 머문다
  let asked = "";
  page.once("dialog", (dialog) => {
    asked = dialog.message();
    void dialog.dismiss();
  });
  await page.getByRole("link", { name: /학생 기록$/ }).click();
  await expect.poll(() => asked).toContain("저장하지 않은");
  await expect(page.getByTestId("aggregate-table")).toBeVisible();
  await expect(page.getByLabel("1번 총점")).toHaveValue("8");

  // 2번 학생은 그 사이 학생이 저장해 버전이 올랐다
  const db = createTestDb();
  try {
    await db.sheetEntry.update({ where: { id: s.entries[1].id }, data: { version: { increment: 1 } } });
  } finally {
    await db.$disconnect();
  }
  await page.getByTestId("aggregate-save").click();
  const rows = page.getByTestId("aggregate-row");
  await expect(rows.nth(0)).toHaveAttribute("data-result", "saved");
  await expect(rows.nth(1)).toHaveAttribute("data-result", "conflict");
  await expect(rows.nth(2)).toHaveAttribute("data-result", "saved");
  await expect(rows.nth(1).getByTestId("row-result")).toContainText("다른 곳에서 바뀌어");
  await expect(page.getByLabel("2번 총점")).toHaveValue(""); // 서버의 최신 값(점수 없음)
  await expect(page.getByLabel("1번 총점")).toHaveValue("8");

  // 점수 없는 학생(2번)은 오름·내림 어느 쪽에서도 뒤
  await sortBy(page, "총점", "ascending");
  expect(await names(page)).toEqual(["학생3", "학생1", "학생2"]);
  await sortBy(page, "총점", "descending");
  expect(await names(page)).toEqual(["학생1", "학생3", "학생2"]);
  await page.reload();
  await hydrated(page);

  const check = createTestDb();
  try {
    const saved = await check.sheetEntry.findMany({ where: { templateId: s.templateId }, orderBy: { student: { number: "asc" } } });
    expect(saved.map((e) => e.score?.toNumber() ?? null)).toEqual([8, null, 7]);
    expect(saved[0].teacherJson).toMatchObject({ cells: { r1: { opinion: "좋음" } } });
  } finally {
    await check.$disconnect();
  }

  // 충돌한 학생은 다시 입력하면 저장된다
  await page.getByLabel("2번 총점").fill("6");
  await page.getByTestId("aggregate-save").click();
  await expect(rows.nth(1)).toHaveAttribute("data-result", "saved");
  await expect(page.getByTestId("aggregate-export")).toHaveAttribute("href", /export\.xlsx\?layout=single&teacherColumns=1/);
});

test("다른 교사가 집계 보기 주소를 열면 403 화면이고 학생 값이 없다", async ({ page }) => {
  const s = await seed();
  await loginAsTeacher(page, await createTeacherAccount("active"));
  const response = await page.goto(`/admin/courses/${s.course.id}/templates/${s.templateId}/entries/aggregate`);
  expect(response!.status()).toBe(403);
  await expect(page.getByRole("heading", { name: "접근 권한이 없습니다" })).toBeVisible();
  await expect(page.getByText("사과")).toHaveCount(0);
});
