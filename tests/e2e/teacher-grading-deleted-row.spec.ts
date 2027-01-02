import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { ENTRY_URL, gradingSchema, neverAnswer, openGrading, timeOut } from "./support/grading";
import { hydrated } from "./support/sheets";

// 이슈 366: 교사가 의견을 쓰던 행을 학생이 지워도 점수 저장이 막히지 않는다. 쓴 글은 화면에 남기고 알린 뒤에 나머지를 저장한다.

const YEAR = 2077; // 다른 spec이 쓰는 학년도와 겹치지 않는 값
const LOST = "그사이 학생이 내용을 바꾸면서 쓰던 행을 지워 저장하지 않았습니다. 「삭제된 행」에 쓴 내용은 저장할 수 없으니 필요하면 옮겨 적어 주세요. 다시 누르면 그 내용을 빼고 저장합니다.";
const SAVED = "저장했습니다.";
const UNREAD = "「삭제된 행」에 쓴 내용을 빼기 전에 최신 내용을 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.";
const DROPPED = "학생이 지운 행에 쓴 내용은 저장하지 않았습니다.";

const schema = {
  version: gradingSchema.version,
  mode: gradingSchema.mode,
  layout: gradingSchema.layout,
  rowMode: "growable",
  columns: [...gradingSchema.columns, { key: "comment", label: "총평", type: "long_text", teacherOnly: true }],
};
const ROW1 = { id: "r1", cells: { memo: "사과" } };
const ROW2 = { id: "r2", cells: { memo: "배" } };

const score = (page: Page) => page.getByLabel("총점", { exact: true });
const opinion = (page: Page, row: number) => page.getByLabel(`${row}번째 행 교사 의견`, { exact: true });
const goneOpinion = (page: Page) => page.getByLabel("삭제된 행 교사 의견", { exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const panel = (page: Page) => page.getByTestId("panel-message");
const goneRow = (page: Page) => page.locator('[data-testid="teacher-row"][data-removed]');
const rows = (page: Page) => page.getByTestId("teacher-row");

const open = (page: Page, numbers?: number[]) => openGrading(page, YEAR, numbers, { schema, rows: [ROW1, ROW2] });

/** 학생의 저장: 행을 바꾸고 버전을 올린다. */
async function studentSaves(entryId: string, data: object[]) {
  const db = createTestDb();
  await db.sheetEntry.update({ where: { id: entryId }, data: { dataJson: { rows: data }, version: { increment: 1 } } });
  await db.$disconnect();
}

async function stored(entryId: string) {
  const db = createTestDb();
  const row = await db.sheetEntry.findUniqueOrThrow({ where: { id: entryId } });
  await db.$disconnect();
  const teacher = row.teacherJson as { cells?: Record<string, Record<string, unknown>> } | null;
  return { status: row.status, score: row.score?.toNumber() ?? null, cells: teacher?.cells ?? {} };
}

function countPatches(page: Page) {
  const sent = { count: 0 };
  page.on("request", (req) => ENTRY_URL.test(req.url()) && req.method() === "PATCH" && sent.count++);
  return sent;
}

/** 두 행에 의견, 총점을 쓴 뒤 학생이 2행을 지운다. */
async function writeAndDelete(page: Page, entryId: string) {
  await score(page).fill("7");
  await opinion(page, 1).fill("1행 의견");
  await opinion(page, 2).fill("2행 의견");
  await studentSaves(entryId, [ROW1]);
}

const REST_SAVED = { score: 7, cells: { r1: { opinion: "1행 의견" } } };

test("저장: 첫 번째에는 알리고 쓴 글을 남기며, 다시 누르면 나머지만 저장한다", async ({ page }) => {
  const { entry } = await open(page);
  await writeAndDelete(page, entry.id);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  await expect(goneOpinion(page)).toHaveValue("2행 의견");
  await expect(button(page, "삭제된 행 소감 메모 달기")).toBeDisabled();
  await expect(score(page)).toHaveValue("7");
  await expect(opinion(page, 1)).toHaveValue("1행 의견");
  expect(await stored(entry.id)).toMatchObject({ score: null, cells: {} });

  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(`${SAVED} ${DROPPED}`);
  await expect(goneRow(page)).toHaveCount(0);
  await expect(button(page, "저장")).toBeDisabled();
  expect(await stored(entry.id)).toEqual({ status: "submitted", ...REST_SAVED });
});

test("저장: 지워진 행의 입력뿐이면 다시 누를 때 요청 없이 비운다", async ({ page }) => {
  const { entry } = await open(page);
  await opinion(page, 2).fill("2행 의견");
  await studentSaves(entry.id, [ROW1]);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  const patches = countPatches(page);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(DROPPED);
  await expect(rows(page)).toHaveCount(1);
  await expect(button(page, "저장")).toBeDisabled();
  expect(patches.count).toBe(0);
  expect(await stored(entry.id)).toMatchObject({ score: null, cells: {} });
});

test("저장하고 다음: 첫 번째에는 멈추고 두 번째에 저장하고 넘어간다", async ({ page }) => {
  const { entry } = await open(page, [1, 2]);
  await writeAndDelete(page, entry.id);
  await button(page, "저장하고 다음").click();
  await expect(panel(page)).toHaveText(LOST);
  await expect(page.getByTestId("entry-title")).toContainText("1번");
  await button(page, "저장하고 다음").click();
  await expect(page.getByTestId("entry-title")).toContainText("2번");
  expect(await stored(entry.id)).toMatchObject(REST_SAVED);
});

test("채점 완료: 첫 번째에는 멈추고 두 번째에 저장하고 완료한다", async ({ page }) => {
  const { entry } = await open(page);
  await writeAndDelete(page, entry.id);
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(LOST);
  await expect(page.getByTestId("status-label")).toHaveText("제출");
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(`채점 완료로 바꿨습니다. 학생 화면에서 메모를 볼 수 있습니다. ${DROPPED}`);
  expect(await stored(entry.id)).toMatchObject({ status: "graded", ...REST_SAVED });
});

test("알린 뒤 삭제된 행의 칸을 다시 고치면 다시 알린다", async ({ page }) => {
  const { entry } = await open(page);
  await writeAndDelete(page, entry.id);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  await goneOpinion(page).fill("고친 2행 의견");
  const patches = countPatches(page);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  await expect(goneOpinion(page)).toHaveValue("고친 2행 의견");
  expect(patches.count).toBe(0);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(`${SAVED} ${DROPPED}`);
  expect(await stored(entry.id)).toMatchObject(REST_SAVED);
});

test("저장 전에 이미 최신 내용을 받았으면 삭제된 행으로 보이고, 저장하면 요청 없이 먼저 알린다", async ({ page }) => {
  const { entry } = await open(page);
  await writeAndDelete(page, entry.id);
  await button(page, "재작성 허용").click();
  await page.getByRole("dialog").getByRole("button", { name: "재작성 허용" }).click();
  await expect(goneOpinion(page)).toHaveValue("2행 의견");
  const patches = countPatches(page);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  expect(patches.count).toBe(0);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(`${SAVED} ${DROPPED}`);
  expect(await stored(entry.id)).toMatchObject(REST_SAVED);
});

test("알린 뒤 행이 되살아나면 그 의견도 저장되고, 다시 지워지면 다시 알린다", async ({ page }) => {
  const { entry } = await open(page);
  await writeAndDelete(page, entry.id);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  await studentSaves(entry.id, [ROW1, ROW2]);
  await button(page, "재작성 허용").click();
  await page.getByRole("dialog").getByRole("button", { name: "재작성 허용" }).click();
  await expect(opinion(page, 2)).toHaveValue("2행 의견");
  await studentSaves(entry.id, [ROW1]);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  await expect(goneOpinion(page)).toHaveValue("2행 의견");

  await studentSaves(entry.id, [ROW1, ROW2]);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  await expect(opinion(page, 2)).toHaveValue("2행 의견");
  expect(await stored(entry.id)).toMatchObject({ score: 7, cells: { r1: { opinion: "1행 의견" }, r2: { opinion: "2행 의견" } } });
});

test("쓰다가 지운 빈 칸만 있는 행은 알리지 않고 한 번에 저장한다", async ({ page }) => {
  const { entry } = await open(page);
  await score(page).fill("7");
  await opinion(page, 2).fill("썼다");
  await opinion(page, 2).fill("");
  await studentSaves(entry.id, [ROW1]);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  await expect(rows(page)).toHaveCount(1);
  expect(await stored(entry.id)).toMatchObject({ score: 7, cells: {} });
});

test("삭제된 행의 긴 글 창은 글을 모두 지워도 닫히지 않는다", async ({ page }) => {
  const { entry } = await open(page);
  await page.getByRole("button", { name: "2번째 행 총평" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("긴 총평");
  await page.getByRole("dialog").getByRole("button", { name: "완료" }).click();
  await studentSaves(entry.id, [ROW1]);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  await page.getByRole("button", { name: "삭제된 행 총평" }).click();
  const box = page.getByRole("dialog").getByRole("textbox");
  await expect(box).toHaveValue("긴 총평");
  await box.fill("");
  await box.fill("다시 쓴 총평");
  await expect(box).toHaveValue("다시 쓴 총평");
});

test("저장된 의견이 남아 있는 삭제된 행은 계속 고쳐 저장한다", async ({ page }) => {
  const { entry } = await open(page);
  await opinion(page, 2).fill("저장한 의견");
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  await studentSaves(entry.id, [ROW1]);
  await page.reload();
  await hydrated(page);
  await expect(goneOpinion(page)).toHaveValue("저장한 의견");
  await goneOpinion(page).fill("고친 의견");
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  await expect(goneOpinion(page)).toHaveValue("고친 의견");
  expect(await stored(entry.id)).toMatchObject({ cells: { r2: { opinion: "고친 의견" } } });
});

test("다시 읽기가 실패해도 화면이 풀리고 입력이 남는다", async ({ page }) => {
  const { entry } = await open(page);
  await writeAndDelete(page, entry.id);
  await page.route(ENTRY_URL, (route) => (route.request().method() === "GET" ? route.abort("connectionreset") : route.fallback()));
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText("행을 찾을 수 없습니다: r2");
  await expect(score(page)).toBeEnabled();
  await expect(score(page)).toHaveValue("7");
  await expect(opinion(page, 2)).toHaveValue("2행 의견");
  await expect(opinion(page, 1)).toHaveAttribute("aria-invalid", "true");

  // 앞에서 남은 강조는 알리고 멈출 때 지운다
  await page.unroute(ENTRY_URL);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  await expect(opinion(page, 1)).not.toHaveAttribute("aria-invalid");
  await expect(goneOpinion(page)).not.toHaveAttribute("aria-invalid");
});

test("값이 거부된 400에서는 읽은 내용을 반영하지 않아, 다음 저장이 학생의 수정을 알린다", async ({ page }) => {
  const { entry } = await open(page, [1, 2]);
  const db = createTestDb();
  const columns = schema.columns.map((c) => (c.key === "pt" ? { ...c, max: 5 } : c));
  await db.sheetTemplate.update({ where: { id: entry.templateId }, data: { schemaJson: { ...schema, columns } } });
  await db.$disconnect();
  const point = page.getByLabel("1번째 행 항목 점수", { exact: true });
  await point.fill("8");
  await studentSaves(entry.id, [{ id: "r1", cells: { memo: "바나나" } }, ROW2]);
  await button(page, "저장하고 다음").click();
  await expect(point).toHaveAttribute("aria-invalid", "true");
  await expect(panel(page)).toContainText("5");
  await point.fill("3");
  await button(page, "저장하고 다음").click();
  await expect(panel(page)).toHaveText(`${SAVED} 그사이 학생이 내용을 바꿨습니다. 확인한 뒤 넘어가 주세요.`);
  await expect(page.getByTestId("entry-title")).toContainText("1번");
  expect(await stored(entry.id)).toMatchObject({ cells: { r1: { pt: 3 } } });
});

test("채점 완료: 저장은 됐는데 완료가 실패하면 실패 문구 뒤에도 뺀 내용을 알린다", async ({ page }) => {
  const { entry } = await open(page);
  await writeAndDelete(page, entry.id);
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(LOST);
  await page.route(/\/entries\/[^/]+\/grade$/, async (route) => {
    await studentSaves(entry.id, [ROW1]); // 저장과 완료 사이에 학생이 저장했다
    await route.fallback();
  });
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(`다른 곳에서 바뀌었습니다. 내용을 확인한 뒤 다시 눌러 주세요. ${DROPPED}`);
  expect(await stored(entry.id)).toMatchObject({ status: "submitted", ...REST_SAVED });
});

test("지워진 행의 입력뿐이어도 비우기 전에 행이 되살아났으면 저장한다", async ({ page }) => {
  const { entry } = await open(page);
  await opinion(page, 2).fill("2행 의견");
  await studentSaves(entry.id, [ROW1]);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  await studentSaves(entry.id, [ROW1, ROW2]);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  await expect(opinion(page, 2)).toHaveValue("2행 의견");
  await expect(goneRow(page)).toHaveCount(0);
  expect(await stored(entry.id)).toMatchObject({ cells: { r2: { opinion: "2행 의견" } } });
});

/** 지워진 행의 글만 쓴 채 한 번 알림을 받는다. */
async function toldOnly(page: Page, entryId: string, press: string) {
  await opinion(page, 2).fill("2행 의견");
  await studentSaves(entryId, [ROW1]);
  await button(page, press).click();
  await expect(panel(page)).toHaveText(LOST);
}

for (const press of ["저장", "저장하고 다음"]) {
  test(`비우기 전의 다시 읽기가 실패하면 글을 남기고 멈춘다(${press})`, async ({ page }) => {
    const { entry } = await open(page, [1, 2]);
    await toldOnly(page, entry.id, press);
    await studentSaves(entry.id, [ROW1, ROW2]);
    await page.route(ENTRY_URL, (route) => (route.request().method() === "GET" ? route.abort("connectionreset") : route.fallback()));
    await button(page, press).click();
    await expect(panel(page)).toHaveText(UNREAD);
    await expect(goneOpinion(page)).toHaveValue("2행 의견");
    await page.unroute(ENTRY_URL);
    await button(page, "저장").click();
    await expect(panel(page)).toHaveText(SAVED);
    expect(await stored(entry.id)).toMatchObject({ cells: { r2: { opinion: "2행 의견" } } });
  });
}

test("비울 때 다시 읽은 내용이 바뀌었으면 보이고, 「저장하고 다음」은 저장했다고 하지 않고 멈춘다", async ({ page }) => {
  const { entry } = await open(page, [1, 2]);
  await toldOnly(page, entry.id, "저장하고 다음");
  const db = createTestDb();
  await db.sheetEntry.update({ where: { id: entry.id }, data: { dataJson: { rows: [{ id: "r1", cells: { memo: "바나나" } }] }, score: 9, version: { increment: 1 } } });
  await db.$disconnect();
  await button(page, "저장하고 다음").click();
  await expect(panel(page)).toHaveText(`그사이 학생이 내용을 바꿨습니다. 확인한 뒤 넘어가 주세요. ${DROPPED}`);
  await expect(page.getByTestId("entry-title")).toContainText("1번");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("바나나");
  await expect(score(page)).toHaveValue("9");
  await expect(button(page, "저장")).toBeDisabled();
  expect(await stored(entry.id)).toMatchObject({ score: 9, cells: {} });
  await button(page, "저장하고 다음").click();
  await expect(page.getByTestId("entry-title")).toContainText("2번");
});

test("채점 완료: 저장할 것 없이 비울 때 학생이 내용을 바꿨으면 완료하지 않고 보인다", async ({ page }) => {
  const { entry } = await open(page);
  await toldOnly(page, entry.id, "채점 완료");
  await studentSaves(entry.id, [{ id: "r1", cells: { memo: "바나나" } }]);
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(`다른 곳에서 바뀌었습니다. 내용을 확인한 뒤 다시 눌러 주세요. ${DROPPED}`);
  await expect(rows(page)).toContainText("바나나");
  expect(await stored(entry.id)).toMatchObject({ status: "submitted" });
  await button(page, "채점 완료").click();
  await expect(page.getByTestId("status-label")).toHaveText("채점 완료");
  expect(await stored(entry.id)).toMatchObject({ status: "graded" });
});

test("답 없는 저장의 확인 읽기에서 행 삭제가 드러나면 다음에 알리고, 그다음에 나머지를 저장한다", async ({ page }) => {
  await page.clock.install();
  const { entry } = await open(page);
  await score(page).fill("7");
  await opinion(page, 1).fill("1행 의견");
  await opinion(page, 2).fill("2행 의견");
  const held = await neverAnswer(page, ENTRY_URL, false, "PATCH");
  await timeOut(page, held, async () => {
    await button(page, "저장").click();
    await held.sent;
    await studentSaves(entry.id, [ROW1]);
  });
  await expect(panel(page)).toHaveText("저장하지 못했습니다. 다시 시도해 주세요.");
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(LOST);
  await expect(goneOpinion(page)).toHaveValue("2행 의견");
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(`${SAVED} ${DROPPED}`);
  expect(await stored(entry.id)).toMatchObject(REST_SAVED);
});
