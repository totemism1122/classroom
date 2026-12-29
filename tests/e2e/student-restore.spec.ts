import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { expectSaved, loginStudent, openGrid, readEntry, saveState, seedSheetCourse } from "./support/sheets";

// ADR 0035(이슈 259): 학생이 이전 저장본으로 되돌린다. iPad·크롬북·폭 375.
test.describe.configure({ timeout: 120_000 });
const db = createTestDb();
test.afterAll(() => db.$disconnect());

const cell = (page: Page, row: number, label: string) => page.getByLabel(`${row}번째 행 ${label}`, { exact: true });
const dialog = (page: Page) => page.getByTestId("restore-dialog");
const writes = /\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/;

/** 「처음 글」이 저장본으로 남고 지금은 「나중 글」인 표를 연다. */
async function prepare(page: Page) {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("처음 글");
  await cell(page, 1, "점수").focus();
  await expectSaved(page);
  const entry = (await readEntry(seed.assessmentId, student.id))!;
  await db.sheetEntryVersion.create({
    data: { entryId: entry.id, studentId: student.id, version: entry.version, reason: "periodic", dataJson: entry.dataJson as never, teacherJson: {}, status: "draft" },
  });
  await cell(page, 1, "이름").fill("나중 글");
  await cell(page, 1, "점수").focus();
  await expectSaved(page);
  return { seed, student, entryId: entry.id };
}

async function pick(page: Page, name: RegExp) {
  await page.getByRole("button", { name: "이전 저장본" }).click();
  await dialog(page).getByRole("button", { name }).first().click();
  await expect(dialog(page).getByRole("button", { name: "이 내용으로 되돌리기" })).toBeEnabled();
}
const apply = (page: Page) => dialog(page).getByRole("button", { name: "이 내용으로 되돌리기" }).click();
const DATE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/;

for (const width of [null, 375]) {
  test(`저장본을 미리 보고 되돌리고, 직전으로 다시 돌아온다${width ? `(폭 ${width})` : ""}`, async ({ page }) => {
    if (width) await page.setViewportSize({ width, height: 700 });
    const messages: string[] = [];
    page.on("dialog", (d) => {
      messages.push(d.message());
      void d.accept();
    });
    await prepare(page);
    const submit = page.getByRole("button", { name: "제출", exact: true });
    const before = await submit.boundingBox();

    await pick(page, DATE);
    await expect(dialog(page)).toContainText("처음 글");
    await apply(page);
    await expect(dialog(page)).toHaveCount(0);
    expect(messages[0]).toBe("이 시각의 내용으로 바꿀까요? 사진은 바뀌지 않습니다. 지금 내용도 저장본으로 남습니다.");
    await expect(page.getByTestId("restore-notice")).toContainText("저장본의 내용으로 바꿨습니다.");
    await expect(cell(page, 1, "이름")).toHaveValue("처음 글");
    expect(await submit.boundingBox()).toEqual(before);

    await pick(page, /되돌리기 직전/);
    await apply(page);
    await expect(cell(page, 1, "이름")).toHaveValue("나중 글");
    // 되돌린 뒤 이어 쓰면 묻지 않고 저장한다
    await cell(page, 1, "이름").fill("이어 쓴 글");
    await cell(page, 1, "점수").focus();
    await expectSaved(page);
  });
}

test("답을 잃으면 서버의 지금 내용을 읽고 이어 써도 묻지 않으며, 그사이 바뀌었으면 최신 내용을 보인다", async ({ page }) => {
  page.on("dialog", (d) => void d.accept());
  const { entryId } = await prepare(page);
  await page.route("**/restore", async (route) => {
    await route.fetch(); // 서버는 되돌렸지만
    await route.abort("internetdisconnected"); // 답을 받지 못한다
  });
  await pick(page, DATE);
  await apply(page);
  await expect(page.getByTestId("restore-notice")).toContainText("되돌렸는지 확인하지 못해");
  await expect(cell(page, 1, "이름")).toHaveValue("처음 글");
  await cell(page, 1, "이름").fill("답 잃은 뒤");
  await cell(page, 1, "점수").focus();
  await expectSaved(page);
  await page.unroute("**/restore");

  await pick(page, DATE);
  await db.sheetEntry.update({ where: { id: entryId }, data: { version: { increment: 1 }, dataJson: { rows: [{ id: "r1", cells: { name: "다른 곳의 글" } }] } } });
  await apply(page);
  await expect(page.getByTestId("restore-notice")).toContainText("그사이 내용이 바뀌어 최신 내용을 불러왔습니다.");
});

test("보내지 못한 글이 있으면 되돌리지 않는다", async ({ page }) => {
  page.on("dialog", (d) => void d.accept());
  const { seed, student } = await prepare(page);
  await page.route(writes, (route) => (route.request().method() === "GET" ? route.continue() : route.abort("internetdisconnected")));
  await cell(page, 1, "이름").fill("못 보낸 글");
  await cell(page, 1, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await pick(page, DATE);
  await apply(page);
  await expect(dialog(page)).toContainText("저장하지 못한 내용이 있어 되돌릴 수 없습니다.");
  await expect(cell(page, 1, "이름")).toHaveValue("못 보낸 글");
  expect(JSON.stringify((await readEntry(seed.assessmentId, student.id))!.dataJson)).toContain("나중 글");
});
