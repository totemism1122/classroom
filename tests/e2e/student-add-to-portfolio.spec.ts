import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { closeTabToday, expectSaved, hydrated, loginStudent, openGrid, readEntry, seedProblems, seedSheetCourse } from "./support/sheets";

// 이슈 257(ADR 0037): 연습문제의 「포트폴리오에 담기」. iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
test.describe.configure({ timeout: 120_000 });

const addButton = (page: Page) => page.getByRole("button", { name: "포트폴리오에 담기" });
const message = (page: Page) => page.getByTestId("portfolio-message");
const SUMMARY = "1-1 다항식 · 하 · 하 문항 본문";

const schema = {
  version: 1,
  mode: "portfolio",
  layout: "rows",
  rowMode: "growable",
  columns: [
    { key: "note", label: "감상", type: "text" },
    { key: "ref", label: "문항", type: "problem_ref" },
  ],
};

/** 문항 열이 있는 포트폴리오 표들(시드의 「독서 기록」은 문항 열이 없다). */
async function setup(page: Page, titles: string[]) {
  const seed = await seedSheetCourse();
  const problems = await seedProblems(seed.courseId);
  const db = createTestDb();
  const tables: string[] = [];
  try {
    for (const title of titles) tables.push((await db.sheetTemplate.create({ data: { courseId: seed.courseId, title, mode: "portfolio", schemaJson: schema, published: true } })).id);
  } finally {
    await db.$disconnect();
  }
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  return { seed, problems, student, tables };
}

async function openProblems(page: Page, courseId: string) {
  await page.goto(`/courses/${courseId}/problems`);
  await hydrated(page);
  await expect(page.getByTestId("problem-body")).toContainText("하 문항 본문");
}

const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });

test("저장한 적 없는 학생의 첫 담기, 열어 둔 표 탭에는 묻는 창 없이 보이고, 다시 누르면 이미 담겨 있다", async ({ page, context }) => {
  const { seed, problems, student, tables } = await setup(page, ["오답 노트"]);
  await openProblems(page, seed.courseId);
  await expect(addButton(page)).toBeVisible();
  expect((await addButton(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await addButton(page).click();
  await expect(message(page)).toContainText("하 1번 문항을 「오답 노트」의 「문항」, 맨 아래 1번째 행에 담았습니다.");
  await shot(page, "added");
  expect((await readEntry(tables[0], student.id))!.dataJson).toMatchObject({ rows: [{ cells: { ref: { id: problems.lowId } } }] });

  // 표를 다른 탭에 열어 둔 채 다른 문항을 담는다
  const sheet = await context.newPage();
  await openGrid(sheet, seed.courseId, "portfolio", tables[0]);
  await sheet.getByLabel("1번째 행 감상", { exact: true }).fill("첫 감상");
  await expectSaved(sheet);
  await page.bringToFront();
  await page.getByRole("tab", { name: /중 \(1\)/ }).click();
  await expect(page.getByTestId("problem-body")).toContainText("중 문항 본문");
  await expect(message(page)).toContainText("하 1번"); // 안내는 난이도를 넘겨도 남는다
  await addButton(page).click();
  await expect(message(page)).toContainText("중 1번 문항을 「오답 노트」의 「문항」, 맨 아래 2번째 행에 담았습니다.");

  await sheet.bringToFront();
  await expect(sheet.getByRole("button", { name: /^2번째 행 문항 \(문항 고르기 창 열기\)/ })).toContainText("중 문항 본문");
  await sheet.getByLabel("2번째 행 감상", { exact: true }).fill("둘째 감상");
  await expectSaved(sheet);
  await expect(sheet.getByRole("button", { name: "올리기" })).toHaveCount(0);
  expect((await readEntry(tables[0], student.id))!.dataJson).toMatchObject({
    rows: [{ cells: { note: "첫 감상", ref: { id: problems.lowId } } }, { cells: { note: "둘째 감상", ref: { id: problems.midId } } }],
  });

  await page.bringToFront();
  await addButton(page).click();
  await expect(message(page)).toContainText("중 1번 문항은 이미 「오답 노트」에 담겨 있습니다.");
  await message(page).getByRole("link", { name: "표 열기" }).click();
  await expect(page.getByRole("button", { name: /^1번째 행 문항 \(문항 고르기 창 열기\)/ })).toContainText(SUMMARY);
});

test("표가 둘이면 고르고, 담긴 표는 '담겨 있음'으로 보여 고를 수 없다", async ({ page }) => {
  const { seed, student, tables } = await setup(page, ["오답 노트", "탐구 기록"]);
  await openProblems(page, seed.courseId);
  await addButton(page).click();
  const picker = page.getByRole("dialog", { name: "하 1번 문항을 담을 곳" });
  await expect(picker.getByRole("button", { name: "오답 노트 · 문항" })).toBeVisible();
  await shot(page, "picker");
  await picker.getByRole("button", { name: "오답 노트 · 문항" }).click();
  await expect(message(page)).toContainText("「오답 노트」의 「문항」, 맨 아래 1번째 행에 담았습니다.");

  await addButton(page).click();
  const contained = picker.getByRole("button", { name: /^오답 노트\s*담겨 있음$/ });
  await expect(contained).toBeDisabled();
  await shot(page, "picker-contained");
  await picker.getByRole("button", { name: "닫기", exact: true }).click();
  await expect(picker).toHaveCount(0);
  expect(await readEntry(tables[1], student.id)).toBeNull();

  await addButton(page).click();
  await picker.getByRole("button", { name: "탐구 기록 · 문항" }).click();
  await expect(message(page)).toContainText("「탐구 기록」의 「문항」, 맨 아래 1번째 행에 담았습니다.");
});

test("포트폴리오가 닫힌 시간에는 버튼을 누르면 알리고 담지 않는다", async ({ page }) => {
  const { seed, student, tables } = await setup(page, ["오답 노트"]);
  await closeTabToday(seed.courseId, "portfolio");
  await openProblems(page, seed.courseId);
  await addButton(page).click();
  await expect(message(page)).toContainText("하 1번: 지금은 포트폴리오를 작성할 수 있는 시간이 아닙니다.");
  await shot(page, "closed");
  expect(await readEntry(tables[0], student.id)).toBeNull();
});
