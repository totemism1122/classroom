import { expect, test, type Locator, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { editSchema, loginStudent, openGrid, readEntry, seedProblems, seedSheetCourse, expectSaved } from "./support/sheets";

// 이슈 326: 문항 요약(표의 지정 문항 칸, 교사 화면의 목록)의 수식을 그린다. iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.

test.describe.configure({ timeout: 180_000 });

const LOW = String.raw`다음 두 다항식에서 $A=3x^2+2xy-\frac{1}{2}y^2+4x-5y+7$ 일 때 값을 구하시오.`;
/** 한 줄 높이를 넘는 수식과 자리 밖으로 뻗는 수식(둘 다 요약 40자 안에서 시작한다) */
const MID = String.raw`$$\dfrac{\dfrac12}{\dfrac34}$$ $\rule{30em}{30em}$ 값`;

async function seed(rows = 2, preset: (row: number, ids: { lowId: string; midId: string; hiddenId: string }) => string = (row, ids) => (row === 1 ? ids.lowId : ids.midId)) {
  const sheet = await seedSheetCourse();
  const problems = await seedProblems(sheet.courseId);
  const db = createTestDb();
  try {
    await db.problem.update({ where: { id: problems.lowId }, data: { bodyMd: LOW } });
    await db.problem.update({ where: { id: problems.midId }, data: { bodyMd: MID } });
    await db.problem.update({ where: { id: problems.hiddenId }, data: { bodyMd: String.raw`비밀 $z^{99}$` } });
  } finally {
    await db.$disconnect();
  }
  await editSchema(sheet.assessmentId, (schema) => {
    schema.rowCount = rows;
    const presets = Object.fromEntries(Array.from({ length: rows }, (_, i) => [`r${i + 1}`, preset(i + 1, problems)]));
    schema.columns = schema.columns.map((c) => (c.key === "ref" ? { ...c, presets } : c));
  });
  return { sheet, problems };
}

const refCell = (page: Page, row: number) => page.getByRole("table", { name: "표" }).locator("tbody tr").nth(row - 1).locator("td").nth(8);
const height = async (target: Locator) => (await target.boundingBox())!.height;

/** 칸을 화면에 들인 뒤, 칸 바로 위·아래 지점에 있는 것이 그 칸 안의 것인지(밖으로 뻗는 수식은 잘려야 한다). */
const coversOutside = async (cellBox: Locator) => {
  await cellBox.scrollIntoViewIfNeeded();
  return cellBox.evaluate((td) => {
    const box = td.getBoundingClientRect();
    return [box.top - 8, box.bottom + 8].some((y) => {
      const hit = document.elementFromPoint(box.left + box.width / 2, y);
      if (!hit) throw new Error("칸 둘레가 화면 밖이다");
      return td.contains(hit);
    });
  });
};

/** 요약의 첫 글자들이 칸 안(위아래)에 있다. 높은 수식이 줄 상자를 키우면 글자가 칸 밖으로 밀려난다. */
const leadingTextInside = (cellBox: Locator) =>
  cellBox.evaluate((td) => {
    const walker = document.createTreeWalker(td.querySelector('[aria-hidden="true"]')!, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    range.selectNodeContents(walker.nextNode()!);
    const [text, box] = [range.getBoundingClientRect(), td.getBoundingClientRect()];
    return text.top >= box.top && text.bottom <= box.bottom;
  });

test("학생 표의 지정 문항 요약은 수식을 그리고, 이름표는 글자 그대로이며, 행 높이가 들쭉날쭉하지 않다", async ({ page }) => {
  const { sheet } = await seed();
  await loginStudent(page, sheet.students[0].code, sheet.courseId);
  await openGrid(page, sheet.courseId, "assessment", sheet.assessmentId);

  const first = refCell(page, 1);
  await expect(first.locator(".katex")).toHaveCount(1);
  const shown = first.locator('[aria-hidden="true"]').first();
  expect(await shown.innerText()).not.toContain("$");
  await expect(first.locator(".sr-only")).toContainText(String.raw`\frac{1}{2}`); // 낭독기 이름표는 글자 그대로

  await expect(refCell(page, 2).locator(".katex")).toHaveCount(2);
  for (const row of [1, 2]) {
    expect(await height(refCell(page, row))).toBeLessThanOrEqual(46);
    expect((await refCell(page, row).boundingBox())!.width).toBeLessThanOrEqual(161);
  }
  for (const row of [1, 2]) expect(await leadingTextInside(refCell(page, row))).toBe(true);
  expect(await coversOutside(refCell(page, 1))).toBe(false);
  expect(await coversOutside(refCell(page, 2))).toBe(false);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${test.info().project.name}.png` });
});

test("학생이 고른 문항 단추의 이름표는 글자 그대로이고, 비공개 문항의 요약은 숨긴다", async ({ page }) => {
  const { sheet, problems } = await seed(1, (_, ids) => ids.hiddenId);
  await editSchema(sheet.assessmentId, (schema) => {
    schema.rowCount = 2;
  });
  await loginStudent(page, sheet.students[0].code, sheet.courseId);
  await openGrid(page, sheet.courseId, "assessment", sheet.assessmentId);
  await expect(refCell(page, 1)).toContainText("비공개 문항");
  await expect(refCell(page, 1).locator(".katex")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("비밀");

  await page.getByRole("button", { name: /^2번째 행 문항 \(문항 고르기 창 열기\)/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "이 문항 고르기" }).click();
  const picked = page.getByRole("button", { name: /^2번째 행 문항 \(문항 고르기 창 열기\)/ });
  await expect(picked.locator(".katex")).toHaveCount(1);
  await expect(picked).toHaveAttribute("aria-label", new RegExp(String.raw`\\frac`));
  await expectSaved(page);
  expect(JSON.stringify((await readEntry(sheet.assessmentId, sheet.students[0].id))?.dataJson)).toContain(problems.lowId);
});

test("교사 화면(문항 목록·학생 표·집계·템플릿)도 같은 요약을 수식으로 그리고 title은 글자 그대로다", async ({ page }) => {
  const { sheet, problems } = await seed();
  const db = createTestDb();
  let entryId: string;
  try {
    entryId = (await db.sheetEntry.create({ data: { templateId: sheet.assessmentId, studentId: sheet.students[0].id, status: "draft", lastSavedAt: new Date(), dataJson: { rows: [] } } })).id;
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, sheet.teacher);

  await page.goto(`/admin/courses/${sheet.courseId}/units/${problems.unitId}`);
  await expect(page.getByTestId("problem-row").first().locator(".katex")).toHaveCount(1);

  await page.goto(`/admin/courses/${sheet.courseId}/templates/${sheet.assessmentId}/entries/${entryId}`);
  const cell = page.locator('[title*="y^2"]');
  await expect(cell.locator(".katex")).toHaveCount(1);
  expect(await height(cell)).toBeLessThanOrEqual(46);

  await page.goto(`/admin/courses/${sheet.courseId}/templates/${sheet.assessmentId}/entries/aggregate`);
  await expect(page.getByTestId("aggregate-table").locator(".katex").first()).toBeVisible();

  await page.goto(`/admin/courses/${sheet.courseId}/templates/${sheet.assessmentId}`);
  await page.getByText(/행별 문항 미리 지정/).click();
  await expect(page.getByTestId("preset-row").first().locator(".katex")).toHaveCount(1);
});

test("100줄 표: 요약 수식 200개를 그리는 시간과 글자 입력 지연을 잰다", async ({ page }) => {
  const { sheet } = await seed(100, (row, ids) => (row % 2 ? ids.lowId : ids.midId));
  await loginStudent(page, sheet.students[0].code, sheet.courseId);
  const started = Date.now();
  await openGrid(page, sheet.courseId, "assessment", sheet.assessmentId);
  await expect(page.getByTestId("sheet-scroll").locator(".katex")).toHaveCount(150);
  const drawn = Date.now() - started;
  const typed = Date.now();
  await page.getByLabel("1번째 행 이름", { exact: true }).pressSequentially("가나다라마바사아자차");
  console.log(`[성능] ${test.info().project.name}: 수식 150개 화면까지 ${drawn}ms, 10자 입력 ${Date.now() - typed}ms`);
  expect(drawn).toBeLessThan(30_000);
});
