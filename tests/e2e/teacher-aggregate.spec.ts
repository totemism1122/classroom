import { expect, test, type Locator, type Page } from "@playwright/test";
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

async function seed(extraColumns: object[] = []) {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  await addStudentsTo(course.id, [1, 2, 3]);
  const db = createTestDb();
  try {
    const template = await db.sheetTemplate.create({ data: { courseId: course.id, title: TITLE, mode: "assessment", schemaJson: { ...schema, columns: [...schema.columns, ...extraColumns] }, published: true } });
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

// 이슈 359: 점수 칸(총점·교사 전용 숫자 열)은 친 글자를 그대로 들고, 저장할 때만 수로 바꾼다.
const BONUS = { key: "bonus", label: "가산점", type: "number", teacherOnly: true, min: 0, max: 20 };
const score = (page: Page, n: number) => page.getByLabel(`${n}번 총점`);
const bonus = (page: Page, n: number) => page.getByLabel(`${n}번 1행 가산점`);

async function openAggregate(page: Page, s: Awaited<ReturnType<typeof seed>>) {
  await page.goto(`/admin/courses/${s.course.id}/templates/${s.templateId}/entries/aggregate`);
  await hydrated(page);
}

/** 칸을 비우고 글쇠를 하나씩 눌러 쓴다(fill은 값을 한 번에 넣어 중간 글자를 거치지 않는다). */
async function retype(box: Locator, text: string) {
  await box.press("ControlOrMeta+a");
  await box.press("Backspace");
  await box.pressSequentially(text);
}

async function savedNumbers(templateId: string) {
  const db = createTestDb();
  try {
    const entries = await db.sheetEntry.findMany({ where: { templateId }, orderBy: { student: { number: "asc" } } });
    return {
      score: entries.map((e) => e.score?.toNumber() ?? null),
      bonus: entries.map((e) => (e.teacherJson as { cells?: { r1?: { bonus?: number } } } | null)?.cells?.r1?.bonus ?? null),
    };
  } finally {
    await db.$disconnect();
  }
}

test("집계 보기: 점수 칸은 친 글자를 그대로 두고 수로 저장한다", async ({ page }) => {
  const s = await seed([BONUS]);
  await loginAsTeacher(page, s.teacher);
  await openAggregate(page, s);

  for (const box of [score, bonus]) {
    for (const [i, text] of ["1.05", "0.05", "10.0"].entries()) {
      await box(page, i + 1).pressSequentially(text);
      await expect.soft(box(page, i + 1)).toHaveValue(text, { timeout: 2_000 });
    }
  }
  await page.getByTestId("aggregate-save").click();
  await expect(page.getByTestId("panel-message")).toContainText("3명의 점수·교사 열을 저장했습니다.");
  expect(await savedNumbers(s.templateId)).toEqual({ score: [1.05, 0.05, 10], bonus: [1.05, 0.05, 10] });

  // 지우고 다시 쓰기, 지우고 비워 두기(저장된 값이 지워진다)
  for (const box of [score, bonus]) {
    await retype(box(page, 1), "2.05");
    await expect(box(page, 1)).toHaveValue("2.05");
    await retype(box(page, 2), "");
    await expect(box(page, 2)).toHaveValue("");
  }
  await expect(page.getByTestId("aggregate-save")).toContainText("2명");
  await page.getByTestId("aggregate-save").click();
  await expect(page.getByTestId("panel-message")).toContainText("2명의 점수·교사 열을 저장했습니다.");
  expect(await savedNumbers(s.templateId)).toEqual({ score: [2.05, null, 10], bonus: [2.05, null, 10] });
});

test("집계 보기: 잘못된 글은 남기고 나머지만 저장하며, 값이 같은 글은 바뀐 것으로 세지 않는다", async ({ page }) => {
  const s = await seed([BONUS]);
  const db = createTestDb();
  try {
    await db.sheetEntry.update({ where: { id: s.entries[0].id }, data: { score: 8 } });
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, s.teacher);
  await openAggregate(page, s);
  const save = page.getByTestId("aggregate-save");
  const back = page.getByRole("link", { name: /학생 기록$/ });
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.dismiss();
  });

  // 저장값 8에 "8.0": 칸의 글은 남고 바뀐 것이 아니다(단추에 수가 없고 나가기 경고도 없다)
  await retype(score(page, 1), "8.0");
  await expect(score(page, 1)).toHaveValue("8.0");
  await expect(save).toHaveText("일괄 저장");
  await expect(save).toBeDisabled();
  await back.click();
  await page.waitForURL(/\/entries$/);
  expect(asked).toEqual([]);
  await openAggregate(page, s);

  // 잘못된 글만 있어도 나가기 경고가 뜬다(지움으로 여기지 않는다)
  await retype(score(page, 1), "-");
  await expect(score(page, 1)).toHaveValue("-");
  await expect(score(page, 1)).toHaveAttribute("aria-invalid", "true");
  await expect(save).toContainText("1명");
  await back.click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain("저장하지 않은");

  await retype(score(page, 1), "8.0");
  await bonus(page, 1).pressSequentially("25");
  await score(page, 2).pressSequentially("1.005");
  await score(page, 3).pressSequentially("7");
  await expect(bonus(page, 1)).toHaveAttribute("aria-invalid", "true");
  await expect(score(page, 2)).toHaveAttribute("aria-invalid", "true");
  await expect(score(page, 3)).not.toHaveAttribute("aria-invalid");
  // 잘못된 칸은 저장을 누르기 전에도 테두리로 보인다
  const border = (box: Locator) => box.evaluate((el) => getComputedStyle(el).borderTopColor);
  expect(await border(score(page, 2))).toBe(await border(bonus(page, 1)));
  expect(await border(score(page, 2))).not.toBe(await border(score(page, 3)));
  await expect(save).toContainText("3명");

  const patched: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") patched.push(new URL(request.url()).pathname.split("/").at(-1)!);
  });
  await save.click();
  const rows = page.getByTestId("aggregate-row");
  await expect(rows.nth(2)).toHaveAttribute("data-result", "saved");
  await expect(rows.nth(0)).toHaveAttribute("data-result", "error");
  await expect(rows.nth(0).getByTestId("row-result")).toContainText("20 이하");
  await expect(rows.nth(1)).toHaveAttribute("data-result", "error");
  await expect(rows.nth(1).getByTestId("row-result")).toContainText("소수 둘째 자리");
  await expect(page.getByTestId("panel-message")).toContainText("1명 저장, 충돌 0명, 실패 2명");
  expect(patched).toEqual([s.entries[2].id]);
  await expect(bonus(page, 1)).toHaveValue("25");
  await expect(score(page, 2)).toHaveValue("1.005");
  await expect(save).toContainText("2명");
  expect(await savedNumbers(s.templateId)).toEqual({ score: [8, null, 7], bonus: [null, null, null] });

  // 고치면 저장된다
  await retype(bonus(page, 1), "5");
  await retype(score(page, 2), "6");
  await save.click();
  await expect(rows.nth(0)).toHaveAttribute("data-result", "saved");
  await expect(rows.nth(1)).toHaveAttribute("data-result", "saved");
  await expect(score(page, 1)).toHaveValue("8");
  expect(await savedNumbers(s.templateId)).toEqual({ score: [8, 6, 7], bonus: [5, null, null] });
});

test("집계 보기: 범위 밖으로 저장돼 있던 값을 그대로 되돌려 쓰면 바뀐 것이 아니고 나머지가 저장된다", async ({ page }) => {
  const s = await seed([BONUS]);
  const db = createTestDb();
  try {
    // 템플릿의 범위를 나중에 줄이면 범위(20) 밖의 값이 남아 있을 수 있다
    await db.sheetEntry.update({ where: { id: s.entries[0].id }, data: { teacherJson: { cells: { r1: { bonus: 25 } } } } });
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, s.teacher);
  await openAggregate(page, s);

  await retype(bonus(page, 1), "26");
  await expect(bonus(page, 1)).toHaveAttribute("aria-invalid", "true");
  await retype(bonus(page, 1), "25");
  await expect(bonus(page, 1)).not.toHaveAttribute("aria-invalid");
  await expect(page.getByTestId("aggregate-save")).toHaveText("일괄 저장");

  await score(page, 1).pressSequentially("9.5");
  await page.getByTestId("aggregate-save").click();
  await expect(page.getByTestId("panel-message")).toContainText("1명의 점수·교사 열을 저장했습니다.");
  expect(await savedNumbers(s.templateId)).toEqual({ score: [9.5, null, null], bonus: [25, null, null] });
});
