import { expect, test, type Page, type Route } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginStudent, openGrid, pendingDump, pendingKeys, readEntry, saveState, seedSheetCourse } from "./support/sheets";

// 이슈 330: 연결은 있는데 저장에 답이 오지 않으면 20초 뒤에 끊고, 보관 안내를 띄우고, 다시 보낸다.

const nameOf = (page: Page, row: number) => page.getByLabel(`${row}번째 행 이름`, { exact: true });
const isSave = (route: Route) => route.request().method() !== "GET";
const SAVES = /\/(entries\/[^/]+|templates\/[^/]+\/entry)$/;

async function open(page: Page) {
  await page.clock.install();
  const seed = await seedSheetCourse(1);
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  return { seed, student, entry: () => readEntry(seed.assessmentId, student.id) };
}

/** 2초 디바운스를 넘겨 저장을 보낸다. */
async function save(page: Page) {
  await page.clock.fastForward(3_000);
}

async function expectSaved(page: Page) {
  await expect(saveState(page)).toHaveAttribute("data-state", "saved");
}

test("저장에 답이 없으면 20초 뒤에 기기에 보관했다고 알리고, 답이 오기 시작하면 저장한다", async ({ page }) => {
  const { seed, student, entry } = await open(page);
  let sent = 0;
  await page.route(SAVES, (route) => (isSave(route) ? void sent++ : route.continue())); // 답하지 않는다
  await nameOf(page, 1).fill("처음");
  await save(page);
  await expect.poll(() => sent).toBe(1);
  await nameOf(page, 2).fill("기다리며 이어 쓴 글");
  await expect.poll(() => pendingKeys(page)).toEqual([`${student.id}/${seed.assessmentId}`]);
  await expect.poll(() => pendingDump(page)).toContain("기다리며 이어 쓴 글");

  await page.clock.fastForward(21_000);
  await expect(saveState(page)).toHaveAttribute("data-state", "offline");
  await expect(saveState(page)).toContainText("이 기기에 보관 중");

  await page.unroute(SAVES);
  await page.clock.fastForward(40_000); // 걸려 있던 다시 보내기를 끊고, 15초 뒤의 것이 나간다
  await page.clock.fastForward(16_000);
  await expectSaved(page);
  expect(JSON.stringify((await entry())!.dataJson)).toContain("기다리며 이어 쓴 글");
  await expect.poll(() => pendingKeys(page)).toEqual([]);
});

for (const first of [true, false]) {
  test(`서버가 ${first ? "첫 저장" : "저장"}을 처리했는데 답이 없어도, 다시 보낼 때 그 뒤에 쓴 글까지 묻지 않고 저장한다`, async ({ page }) => {
    const { entry } = await open(page);
    if (!first) {
      await nameOf(page, 2).fill("있던 글");
      await save(page);
      await expectSaved(page);
    }
    let processed = false;
    await page.route(SAVES, async (route) => {
      if (!isSave(route) || processed) return route.continue();
      await route.fetch(); // 서버는 처리하고 답은 보내지 않는다
      processed = true;
    });
    await nameOf(page, 1).fill("처음");
    await save(page);
    await expect.poll(() => processed).toBe(true);
    await nameOf(page, 1).fill("처음 이어 쓴 글");
    await page.clock.fastForward(21_000);
    await page.clock.fastForward(16_000);
    await expectSaved(page);
    await expect(page.getByText("다른 곳에서 바뀌었습니다")).toHaveCount(0);
    await expect(nameOf(page, 1)).toHaveValue("처음 이어 쓴 글");
    expect(JSON.stringify((await entry())!.dataJson)).toContain("처음 이어 쓴 글");
  });
}

test("제출이 거부돼 다시 눌러 달라던 안내는 표가 잠기면 남지 않는다", async ({ page }) => {
  const { entry } = await open(page);
  await nameOf(page, 1).fill("가");
  await save(page);
  await expectSaved(page);
  const { id } = (await entry())!;
  await page.route("**/submit", (route) => route.fulfill({ status: 423, contentType: "application/json", body: JSON.stringify({ error: { code: "tab_closed", message: "지금은 제출할 수 없습니다. 다시 눌러 주세요." } }) }));
  page.on("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "제출" }).click();
  await expect(page.getByTestId("submit-message")).toContainText("다시 눌러");
  const db = createTestDb();
  try {
    await db.sheetEntry.update({ where: { id }, data: { status: "submitted", submittedAt: new Date(), version: { increment: 1 } } });
  } finally {
    await db.$disconnect();
  }
  await nameOf(page, 1).fill("다른 곳에서 제출된 뒤 쓴 글");
  await save(page);
  await expect(page.getByTestId("sheet-locked")).toBeVisible();
  await expect(page.getByTestId("submit-message")).toHaveCount(0);
});
