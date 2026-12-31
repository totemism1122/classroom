import { expect, test, type Page, type Route } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { expectSaved, loginStudent, openGrid, readEntry, saveState, seedSheetCourse } from "./support/sheets";

// 이슈 330: 저장에 답이 늦으면 요청은 끊지 않고 20초 뒤에 확인하지 못했다고 알린다. 답이 오면 원래대로 저장한다.

const nameOf = (page: Page, row: number) => page.getByLabel(`${row}번째 행 이름`, { exact: true });
const SAVES = /\/(entries\/[^/]+|templates\/[^/]+\/entry)$/;
const UNANSWERED = "서버에 확인하지 못함 · 이 기기에 보관 중";

async function open(page: Page, mode: "assessment" | "portfolio" = "assessment") {
  await page.clock.install();
  const seed = await seedSheetCourse(1);
  const [student] = seed.students;
  const templateId = mode === "assessment" ? seed.assessmentId : seed.portfolioId;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, mode, templateId);
  return { templateId, student, entry: () => readEntry(templateId, student.id) };
}

/** 2초 디바운스를 넘겨 저장을 보낸다. */
const send = (page: Page) => page.clock.fastForward(3_000);

/** 저장 요청을 하나씩 붙잡는다. 서버는 `answer()` 때 받아 처리한다. */
async function holdSaves(page: Page) {
  const held: Route[] = [];
  await page.route(SAVES, (route) => (route.request().method() === "GET" ? route.continue() : void held.push(route)));
  return {
    arrived: (count: number) => expect.poll(() => held.length).toBe(count),
    answer: () => held.at(-1)!.continue(),
    stop: () => page.unroute(SAVES),
  };
}

const rows = async (entry: () => ReturnType<typeof readEntry>) => JSON.stringify((await entry())!.dataJson);

test("답이 25초에 오면 그 전에 확인하지 못했다고 알리고, 답이 오면 그사이 쓴 글까지 저장한다", async ({ page }) => {
  const { entry } = await open(page);
  const saves = await holdSaves(page);
  await nameOf(page, 1).fill("처음");
  await send(page);
  await saves.arrived(1);
  await page.clock.fastForward(15_000);
  await expect(saveState(page)).toHaveText("저장 중…");
  await nameOf(page, 2).fill("기다리며 이어 쓴 글");
  await page.clock.fastForward(6_000);
  await expect(saveState(page)).toHaveText(UNANSWERED);
  await page.clock.fastForward(4_000);
  await saves.answer();
  await saves.stop();
  await send(page);
  await expectSaved(page);
  await expect(saveState(page)).toHaveText("저장됨");
  expect(await rows(entry)).toContain("기다리며 이어 쓴 글");
});

test("답이 늘 22초여도 마지막 글까지 저장한다", async ({ page }) => {
  const { entry } = await open(page);
  const saves = await holdSaves(page);
  await nameOf(page, 1).fill("글 1");
  for (const round of [1, 2, 3]) {
    await send(page);
    await saves.arrived(round);
    if (round < 3) await nameOf(page, 1).fill(`글 ${round + 1}`);
    await page.clock.fastForward(22_000);
    await expect(saveState(page)).toHaveText(UNANSWERED);
    await saves.answer();
  }
  await expectSaved(page);
  expect(await rows(entry)).toContain("글 3");
});

test("답을 기다리는 동안 추가한 행을 지우면 새로 고친 뒤에도 없다", async ({ page }) => {
  const { entry } = await open(page, "portfolio");
  const saves = await holdSaves(page);
  const titles = page.getByLabel(/번째 행 책 제목$/);
  await page.getByRole("button", { name: "행 추가" }).click();
  await titles.fill("지울 행");
  await send(page);
  await saves.arrived(1);
  await page.clock.fastForward(21_000);
  await expect(saveState(page)).toHaveText(UNANSWERED);
  page.on("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "1번째 행 삭제" }).click();
  await saves.answer();
  await saves.stop();
  await send(page);
  await expectSaved(page);
  await page.reload();
  await expect(saveState(page)).toHaveAttribute("data-state", "saved");
  await expect(titles).toHaveCount(0);
  expect(await rows(entry)).not.toContain("지울 행");
});

test("기기에 두지 못했으면 답이 늦어도 보관했다고 하지 않는다", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, "indexedDB", { value: undefined }));
  await open(page);
  const saves = await holdSaves(page);
  await nameOf(page, 1).fill("처음");
  await send(page);
  await saves.arrived(1);
  await page.clock.fastForward(21_000);
  await expect(saveState(page)).toHaveText("서버에 확인하지 못함");
});

/** 다른 기기에서 제출한 것처럼 DB를 바꾼다. */
async function submitElsewhere(templateId: string, studentId: string) {
  const db = createTestDb();
  try {
    const at = new Date();
    const data = { status: "submitted" as const, submittedAt: at, lastSavedAt: at };
    await db.sheetEntry.upsert({
      where: { templateId_studentId: { templateId, studentId } },
      update: { ...data, version: { increment: 1 } },
      create: { ...data, templateId, studentId, dataJson: { rows: [] }, version: 1 },
    });
  } finally {
    await db.$disconnect();
  }
}

for (const written of [true, false]) {
  test(`${written ? "제출이 거부돼 다시 눌러 달라던" : "입력한 내용이 없어 제출할 수 없다던"} 안내는 표가 잠기면 남지 않는다`, async ({ page }) => {
    const { templateId, student } = await open(page);
    if (written) {
      await nameOf(page, 1).fill("가");
      await send(page);
      await expectSaved(page);
      await page.route("**/submit", (route) => route.fulfill({ status: 423, contentType: "application/json", body: JSON.stringify({ error: { code: "tab_closed", message: "지금은 제출할 수 없습니다. 다시 눌러 주세요." } }) }));
    }
    page.on("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "제출" }).click();
    await expect(page.getByTestId("submit-message")).toContainText(written ? "다시 눌러" : "아직 입력한 내용이 없어");
    await submitElsewhere(templateId, student.id);
    await nameOf(page, 1).fill("다른 곳에서 제출된 뒤 쓴 글");
    await send(page);
    await expect(page.getByTestId("sheet-locked")).toBeVisible();
    await expect(page.getByTestId("submit-message")).toHaveCount(0);
  });
}
