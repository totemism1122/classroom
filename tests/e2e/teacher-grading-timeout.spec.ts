import { expect, test, type Page, type Route } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { ENTRY_URL, gradingSchema, neverAnswer, openGrading, timeOut } from "./support/grading";
import { hydrated } from "./support/sheets";

// 이슈 363: 점수 저장·채점 완료·재작성 허용은 답이 없어도 풀리고, 서버에서 처리됐는지 다시 읽어 확인한다.
// 어느 경우에도 쓰던 입력이 사라지거나 남의 값을 덮지 않는다. 시계는 page.clock으로 앞당긴다.
test.describe.configure({ timeout: 150_000 });

const YEAR = 2075; // 다른 spec이 쓰는 학년도와 겹치지 않는 값
const GRADE_URL = /\/entries\/[^/]+\/grade$/;
const REOPEN_URL = /\/entries\/[^/]+\/reopen$/;
const OPINION = "저장 전 의견";

const score = (page: Page) => page.getByLabel("총점", { exact: true });
const opinion = (page: Page) => page.getByLabel("1번째 행 교사 의견", { exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const panel = (page: Page) => page.getByTestId("panel-message");
const status = (page: Page) => page.getByTestId("status-label");
const unsavedMark = (page: Page) => page.getByText("저장하지 않은 변경이 있습니다.");
const confirmDialog = (page: Page) => page.getByRole("dialog");
const confirmReopen = (page: Page) => confirmDialog(page).getByRole("button", { name: "재작성 허용" });
const reopenError = (page: Page) => page.getByTestId("reopen-error");

const SAVED = "저장했습니다.";
const NOT_SAVED = "저장하지 못했습니다. 다시 시도해 주세요.";
const SAVE_UNKNOWN = "저장됐는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.";
const GRADED = /^채점 완료로 바꿨습니다\./;
const NOT_GRADED = "채점 완료로 바꾸지 못했습니다. 다시 시도해 주세요.";
const GRADE_UNKNOWN = "채점 완료됐는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.";
const REOPENED = "재작성을 허용했습니다. 학생이 다시 고칠 수 있습니다.";
const NOT_REOPENED = "재작성을 허용하지 못했습니다. 다시 시도해 주세요.";
const REOPEN_UNKNOWN = "재작성이 허용됐는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.";
const SUBMITTED_AGAIN = "그사이 다시 제출된 상태입니다. 내용을 확인하고 필요하면 다시 재작성을 허용해 주세요.";
const CHANGED = "다른 곳에서 바뀌었습니다. 내용을 확인한 뒤 다시 눌러 주세요.";

async function start(page: Page, numbers?: number[]) {
  await page.clock.install();
  return openGrading(page, YEAR, numbers);
}

async function write(page: Page) {
  await score(page).fill("7");
  await opinion(page).fill(OPINION);
}

async function expectInputs(page: Page) {
  await expect(score(page)).toHaveValue("7");
  await expect(opinion(page)).toHaveValue(OPINION);
}

async function stored(entryId: string) {
  const db = createTestDb();
  const row = await db.sheetEntry.findUniqueOrThrow({ where: { id: entryId } });
  await db.$disconnect();
  const teacher = row.teacherJson as { cells?: Record<string, Record<string, unknown>> } | null;
  return { status: row.status, score: row.score?.toNumber() ?? null, opinion: teacher?.cells?.r1?.opinion ?? null };
}

/** 다른 곳(학생의 저장, 교사의 다른 화면)의 쓰기: 버전이 오른다. */
async function writeElsewhere(entryId: string, data: { score?: number; dataJson?: object }) {
  const db = createTestDb();
  await db.sheetEntry.update({ where: { id: entryId }, data: { ...data, version: { increment: 1 } } });
  await db.$disconnect();
}

/** 다음 요청은 서버가 처리하지만 화면에는 502가 온다. */
async function gatewayError(page: Page, url: RegExp, method: string) {
  let used = false;
  await page.route(url, async (route) => {
    if (used || route.request().method() !== method) return route.fallback();
    used = true;
    await route.fetch();
    await route.fulfill({ status: 502, body: "Bad Gateway" });
  });
}

/** 쓰기의 답도, 확인 읽기의 답도 오지 않는다. 쓰기는 서버에서 처리된다(`processed`가 false면 닿지도 않는다). */
async function timeOutTwice(page: Page, url: RegExp, method: string, act: () => Promise<unknown>, processed = true) {
  const write = await neverAnswer(page, url, processed, method);
  const read = await neverAnswer(page, ENTRY_URL, false, "GET");
  await timeOut(page, write, act);
  await read.sent;
  await page.clock.fastForward(11_000);
}

const pressSave = (page: Page) => () => button(page, "저장").click();
const pressGrade = (page: Page) => () => button(page, "채점 완료").click();
async function openReopen(page: Page) {
  await button(page, "재작성 허용").click();
  await expect(confirmDialog(page)).toBeVisible();
}

test("점수 저장: 답이 없고 서버에도 안 들어갔으면 15초 뒤에 알리고 풀리며, 다시 누르면 저장된다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  const held = await neverAnswer(page, ENTRY_URL, false, "PATCH");
  await button(page, "저장").click();
  await held.sent;
  await page.clock.fastForward(13_000);
  await expect(score(page)).toBeDisabled();
  await page.clock.fastForward(3_000);
  await expect(panel(page)).toHaveText(NOT_SAVED);
  await expect(score(page)).toBeEnabled();
  await expectInputs(page);
  await expect(unsavedMark(page)).toBeVisible();
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  expect(await stored(entry.id)).toMatchObject({ score: 7, opinion: OPINION });
});

test("점수 저장: 서버에 저장됐는데 답이 없으면 다시 읽어 확인한다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  await timeOut(page, await neverAnswer(page, ENTRY_URL, true, "PATCH"), pressSave(page));
  await expect(panel(page)).toHaveText(SAVED);
  await expectInputs(page);
  await expect(unsavedMark(page)).toHaveCount(0);
  await expect(button(page, "저장")).toBeDisabled();
  expect(await stored(entry.id)).toMatchObject({ score: 7, opinion: OPINION });
});

test("점수 저장: 확인 읽기도 답이 없으면 확인하지 못했다고 알리고, 다시 누르면 저장된다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  await timeOutTwice(page, ENTRY_URL, "PATCH", pressSave(page));
  await expect(panel(page)).toHaveText(SAVE_UNKNOWN);
  await expectInputs(page);
  await expect(score(page)).toBeEnabled();
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  await expect(unsavedMark(page)).toHaveCount(0);
  await expectInputs(page);
  expect(await stored(entry.id)).toMatchObject({ score: 7, opinion: OPINION });
});

test("점수 저장: 답을 못 받은 사이 로그인이 끝났으면 로그인을 안내하고 입력은 남는다", async ({ page }) => {
  await start(page);
  await write(page);
  await page.route(ENTRY_URL, (route) =>
    route.request().method() === "PATCH" ? route.abort("connectionreset") : route.fulfill({ status: 401, json: { error: { code: "unauthorized", message: "로그인이 필요합니다." } } }),
  );
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText("로그인이 필요합니다.");
  await expectInputs(page);
});

test("저장하고 다음: 답을 못 받은 저장이 확인되고 학생이 그대로면 넘어간다", async ({ page }) => {
  const { entry } = await start(page, [1, 2]);
  await write(page);
  await timeOut(page, await neverAnswer(page, ENTRY_URL, true, "PATCH"), () => button(page, "저장하고 다음").click());
  await expect(page.getByTestId("entry-title")).toContainText("2번");
  expect(await stored(entry.id)).toMatchObject({ score: 7, opinion: OPINION });
});

test("저장하고 다음: 답을 못 받은 저장 뒤 학생이 그사이 고쳤으면 넘어가지 않고 알린다", async ({ page }) => {
  const { entry } = await start(page, [1, 2]);
  await write(page);
  const held = await neverAnswer(page, ENTRY_URL, true, "PATCH");
  await button(page, "저장하고 다음").click();
  await held.sent;
  await writeElsewhere(entry.id, { dataJson: { rows: [{ id: "r1", cells: { memo: "바나나" } }] } });
  await page.clock.fastForward(16_000);
  await expect(panel(page)).toHaveText("저장했습니다. 그사이 학생이 내용을 바꿨습니다. 확인한 뒤 넘어가 주세요.");
  await expect(page.getByTestId("entry-title")).toContainText("1번");
  await expect(page.getByText("바나나")).toBeVisible();
  await expectInputs(page);
});

test("남의 총점: 버전 충돌 뒤의 재전송이 실패해도, 고치지 않은 총점은 서버 값을 따르고 다음 저장이 덮지 않는다", async ({ page }) => {
  const { entry } = await start(page);
  await opinion(page).fill(OPINION);
  await writeElsewhere(entry.id, { score: 9 });
  let patches = 0;
  await page.route(ENTRY_URL, (route) => {
    if (route.request().method() !== "PATCH" || ++patches !== 2) return route.fallback();
    return route.fulfill({ status: 409, json: { error: { code: "test", message: "잠시 저장할 수 없습니다." } } });
  });
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText("잠시 저장할 수 없습니다.");
  await expect(score(page)).toHaveValue("9");
  await expect(opinion(page)).toHaveValue(OPINION);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  expect(await stored(entry.id)).toMatchObject({ score: 9, opinion: OPINION });
});

test("남의 총점: 채점 완료의 버전 충돌 뒤에 다시 눌러도 옛 총점으로 덮지 않는다", async ({ page }) => {
  const { entry } = await start(page);
  await writeElsewhere(entry.id, { score: 9 });
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(CHANGED);
  await expect(score(page)).toHaveValue("9");
  await expect(unsavedMark(page)).toHaveCount(0);
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(GRADED);
  expect(await stored(entry.id)).toMatchObject({ status: "graded", score: 9 });
});

test("남의 총점: 답을 못 받고 저장되지 않은 것이 확인된 뒤 다시 저장해도 덮지 않는다", async ({ page }) => {
  const { entry } = await start(page);
  await opinion(page).fill(OPINION);
  const held = await neverAnswer(page, ENTRY_URL, false, "PATCH");
  await button(page, "저장").click();
  await held.sent;
  await writeElsewhere(entry.id, { score: 9 });
  await page.clock.fastForward(16_000);
  await expect(panel(page)).toHaveText(NOT_SAVED);
  await expect(opinion(page)).toHaveValue(OPINION);
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  await expect(score(page)).toHaveValue("9");
  expect(await stored(entry.id)).toMatchObject({ score: 9, opinion: OPINION });
});

test("채점 완료: 답이 없고 서버에도 안 들어갔으면 알리고 풀리며, 다시 누르면 완료된다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  await timeOut(page, await neverAnswer(page, GRADE_URL), pressGrade(page));
  await expect(panel(page)).toHaveText(NOT_GRADED);
  await expect(status(page)).toHaveText("제출");
  await expectInputs(page);
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(GRADED);
  expect(await stored(entry.id)).toMatchObject({ status: "graded", score: 7, opinion: OPINION });
});

test("채점 완료: 서버에 들어갔는데 답이 없으면 다시 읽어 확인한다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  await timeOut(page, await neverAnswer(page, GRADE_URL, true), pressGrade(page));
  await expect(panel(page)).toHaveText(GRADED);
  await expect(button(page, "채점 완료")).toBeDisabled();
  await expectInputs(page);
  expect(await stored(entry.id)).toMatchObject({ status: "graded", score: 7, opinion: OPINION });
});

test("채점 완료: 확인 읽기도 답이 없으면 확인하지 못했다고 알리고, 다시 눌러 이미 끝났다는 답이 오면 완료로 보인다", async ({ page }) => {
  await start(page);
  await write(page);
  await timeOutTwice(page, GRADE_URL, "POST", pressGrade(page));
  await expect(panel(page)).toHaveText(GRADE_UNKNOWN);
  await expectInputs(page);
  const refused = page.waitForResponse((res) => GRADE_URL.test(res.url()) && res.status() === 409);
  await button(page, "채점 완료").click();
  await refused;
  await expect(panel(page)).toHaveText(GRADED);
  await expect(button(page, "채점 완료")).toBeDisabled();
  await expectInputs(page);
});

test("채점 완료: 앞의 저장이 답 없이 확인되면 다시 읽은 버전으로 이어서 완료한다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  await timeOut(page, await neverAnswer(page, ENTRY_URL, true, "PATCH"), pressGrade(page));
  await expect(panel(page)).toHaveText(GRADED);
  await expectInputs(page);
  expect(await stored(entry.id)).toMatchObject({ status: "graded", score: 7, opinion: OPINION });
});

test("채점 완료: 앞의 저장이 확인되지 않으면 완료 요청을 보내지 않는다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  let graded = 0;
  page.on("request", (req) => GRADE_URL.test(req.url()) && graded++);
  await timeOut(page, await neverAnswer(page, ENTRY_URL, false, "PATCH"), pressGrade(page));
  await expect(panel(page)).toHaveText(NOT_SAVED);
  await expectInputs(page);
  expect(graded).toBe(0);
  expect(await stored(entry.id)).toMatchObject({ status: "submitted" });
});

test("재작성 허용: 답이 없고 서버에도 안 들어갔으면 창 안에 알리고 풀리며, 다시 누르면 허용된다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  await openReopen(page);
  await timeOut(page, await neverAnswer(page, REOPEN_URL), () => confirmReopen(page).click());
  await expect(reopenError(page)).toHaveText(NOT_REOPENED);
  await expect(confirmReopen(page)).toBeEnabled();
  await confirmReopen(page).click();
  await expect(confirmDialog(page)).toHaveCount(0);
  await expect(panel(page)).toHaveText(REOPENED);
  await expectInputs(page);
  expect(await stored(entry.id)).toMatchObject({ status: "draft" });
});

test("재작성 허용: 서버에 들어갔는데 답이 없으면 다시 읽어 확인한다", async ({ page }) => {
  await start(page);
  await write(page);
  await openReopen(page);
  await timeOut(page, await neverAnswer(page, REOPEN_URL, true), () => confirmReopen(page).click());
  await expect(confirmDialog(page)).toHaveCount(0);
  await expect(panel(page)).toHaveText(REOPENED);
  await expect(button(page, "재작성 허용")).toBeDisabled();
  await expectInputs(page);
});

test("재작성 허용: 확인 읽기도 답이 없으면 창 안에 알리고, 다시 눌러 허용할 수 없다는 답이 오면 허용된 것으로 보인다", async ({ page }) => {
  await start(page);
  await write(page);
  await openReopen(page);
  await timeOutTwice(page, REOPEN_URL, "POST", () => confirmReopen(page).click());
  await expect(reopenError(page)).toHaveText(REOPEN_UNKNOWN);
  const refused = page.waitForResponse((res) => REOPEN_URL.test(res.url()) && res.status() === 409);
  await confirmReopen(page).click();
  await refused;
  await expect(confirmDialog(page)).toHaveCount(0);
  await expect(panel(page)).toHaveText(REOPENED);
  await expectInputs(page);
});

for (const [when, dirty, text] of [
  ["저장하지 않은 입력이 있으면 저장한 뒤", true, "재작성을 허용했습니다. 화면을 다시 읽지 못했으니 저장하지 않은 입력을 먼저 저장한 뒤 새로 고쳐 주세요."],
  ["저장하지 않은 입력이 없으면", false, "재작성을 허용했습니다. 화면을 다시 읽지 못했으니 새로 고쳐 주세요."],
] as const) {
  test(`재작성 허용: 허용 뒤의 다시 읽기에 답이 없으면 허용됐고 ${when} 새로 고쳐야 한다고 알린다`, async ({ page }) => {
    await start(page);
    if (dirty) await write(page);
    await openReopen(page);
    const read = await neverAnswer(page, ENTRY_URL, false, "GET");
    await confirmReopen(page).click();
    await read.sent;
    await page.clock.fastForward(11_000);
    await expect(confirmDialog(page)).toHaveCount(0);
    await expect(panel(page)).toHaveText(text);
    if (dirty) await expectInputs(page);
  });
}

/** 마감을 지난 것으로 두고, 연장 시각 칸이 나올 때까지 연다. */
async function openExtension(page: Page, templateId: string) {
  const db = createTestDb();
  await db.sheetTemplate.update({ where: { id: templateId }, data: { dueAt: new Date(Date.now() - 86_400_000) } });
  await db.$disconnect();
  await openReopen(page);
  await confirmReopen(page).click();
  await page.getByLabel("연장 시각").fill("2090-01-01T10:00");
}

test("재작성 허용: 연장 시각을 보낸 요청에 답이 없어도 처리됐으면 성공으로 알린다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  await openExtension(page, entry.templateId);
  await timeOut(page, await neverAnswer(page, REOPEN_URL, true), () => confirmReopen(page).click());
  await expect(confirmDialog(page)).toHaveCount(0);
  await expect(panel(page)).toHaveText(REOPENED);
  await expectInputs(page);
  expect(await stored(entry.id)).toMatchObject({ status: "draft" });
});

test("재작성 허용: 처리된 것을 모른 채 연장 시각을 바꿔 다시 누르면, 이미 허용돼 있고 마감이 바뀌지 않았다고 알린다", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  await openExtension(page, entry.templateId);
  await timeOutTwice(page, REOPEN_URL, "POST", () => confirmReopen(page).click());
  await expect(reopenError(page)).toHaveText(REOPEN_UNKNOWN);
  await page.getByLabel("연장 시각").fill("2090-02-02T10:00");
  await confirmReopen(page).click();
  await expect(confirmDialog(page)).toHaveCount(0);
  await expect(panel(page)).toHaveText("재작성은 이미 허용돼 있습니다. 지금 마감은 2090-01-01 10:00이며, 방금 정한 연장 시각으로 바뀌지 않았습니다.");
  await expect(button(page, "재작성 허용")).toBeDisabled();
  await expectInputs(page);
});

test("재작성 허용: 답을 못 받은 요청이 채점 완료 뒤에 늦게 처리돼도 채점 완료가 남는다(이슈 367)", async ({ page }) => {
  const { entry } = await start(page);
  await write(page);
  let late: Route | undefined;
  let arrived!: () => void;
  const sent = new Promise<void>((resolve) => (arrived = resolve));
  await page.route(REOPEN_URL, (route) => {
    late = route; // 붙잡아 두고, 채점 완료 뒤에 화면이 보낸 그대로 서버에 보낸다
    arrived();
  });
  await openReopen(page);
  await timeOut(page, { sent }, () => confirmReopen(page).click());
  await expect(reopenError(page)).toHaveText(NOT_REOPENED);
  await confirmDialog(page).getByRole("button", { name: "취소" }).click();
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(GRADED);

  const res = await late!.fetch();
  expect(res.status()).toBe(409);
  expect(await res.json()).toMatchObject({ error: { code: "version_conflict" } });
  expect(await stored(entry.id)).toMatchObject({ status: "graded", score: 7, opinion: OPINION });
});

test("재작성 허용: 낡은 화면에서 누르면 창을 닫고 바뀐 내용을 보인 뒤, 다시 눌러야 허용된다(이슈 367)", async ({ page }) => {
  const { entry } = await start(page);
  await opinion(page).fill(OPINION);
  await writeElsewhere(entry.id, { score: 9 });
  await openReopen(page);
  await confirmReopen(page).click();
  await expect(confirmDialog(page)).toHaveCount(0);
  await expect(panel(page)).toHaveText(CHANGED);
  await expect(panel(page)).toHaveAttribute("role", "alert");
  await expect(score(page)).toHaveValue("9");
  await expect(opinion(page)).toHaveValue(OPINION);
  expect(await stored(entry.id)).toMatchObject({ status: "submitted" });
  await openReopen(page);
  await confirmReopen(page).click();
  await expect(panel(page)).toHaveText(REOPENED);
  await expect(opinion(page)).toHaveValue(OPINION);
  expect(await stored(entry.id)).toMatchObject({ status: "draft", score: 9 });
});

// 낡은 화면에서 누른 사이 남이 다시 열었다: 학생이 또 제출한 상태일 때만 다시 제출됐다고 한다(이슈 367).
for (const [path, held] of [
  ["409를 받으면", false],
  ["답이 없으면", true],
] as const) {
  for (const [state, graded, text] of [
    ["학생이 또 제출한", false, SUBMITTED_AGAIN],
    ["다시 채점 완료까지 끝난", true, CHANGED],
  ] as const) {
    test(`재작성 허용: 남이 다시 연 뒤 ${state} 기록에 낡은 화면에서 눌러 ${path} 창을 닫고 상태에 맞게 알린다`, async ({ page }) => {
      const { entry } = await start(page);
      await write(page);
      const db = createTestDb();
      await db.sheetEntry.update({ where: { id: entry.id }, data: { reopenedAt: new Date(), score: 9, version: { increment: 1 }, ...(graded ? { status: "graded", gradedAt: new Date() } : {}) } });
      await db.$disconnect();
      await openReopen(page);
      if (held) await timeOut(page, await neverAnswer(page, REOPEN_URL), () => confirmReopen(page).click());
      else await confirmReopen(page).click();
      await expect(confirmDialog(page)).toHaveCount(0);
      await expect(panel(page)).toHaveText(text);
      await expect(panel(page)).toHaveAttribute("role", "alert");
      await expect(status(page)).toHaveText(graded ? "채점 완료" : "제출");
      await expectInputs(page);
      expect(await stored(entry.id)).toMatchObject({ status: graded ? "graded" : "submitted" });
    });
  }
}

test("재작성 허용: 연장 시각을 적은 창에서 409를 받으면 창이 닫히고, 다시 누르면 연장 시각을 다시 물어 허용한다(이슈 367)", async ({ page }) => {
  const { entry } = await start(page);
  await openExtension(page, entry.templateId);
  await writeElsewhere(entry.id, { score: 9 });
  await confirmReopen(page).click();
  await expect(confirmDialog(page)).toHaveCount(0);
  await expect(panel(page)).toHaveText(CHANGED);
  expect(await stored(entry.id)).toMatchObject({ status: "submitted" });
  await openReopen(page);
  await expect(page.getByLabel("연장 시각")).toHaveCount(0);
  await confirmReopen(page).click();
  await expect(page.getByLabel("연장 시각")).toHaveValue("");
  await page.getByLabel("연장 시각").fill("2090-01-01T10:00");
  await confirmReopen(page).click();
  await expect(confirmDialog(page)).toHaveCount(0);
  await expect(panel(page)).toHaveText(REOPENED);
  expect(await stored(entry.id)).toMatchObject({ status: "draft", score: 9 });
});

test("저장하고 다음: 썼다 지워 서버 값과 같은 저장이 답 없이 끝난 사이 학생이 저장했으면 넘어가지 않는다", async ({ page }) => {
  const { entry } = await start(page, [1, 2]);
  await opinion(page).fill("썼다 지움");
  await opinion(page).fill("");
  const held = await neverAnswer(page, ENTRY_URL, false, "PATCH");
  await button(page, "저장하고 다음").click();
  await held.sent;
  await writeElsewhere(entry.id, { dataJson: { rows: [{ id: "r1", cells: { memo: "바나나" } }] } });
  await page.clock.fastForward(16_000);
  await expect(panel(page)).toHaveText("저장했습니다. 그사이 학생이 내용을 바꿨습니다. 확인한 뒤 넘어가 주세요.");
  await expect(page.getByTestId("entry-title")).toContainText("1번");
});

/** 총점을 원래 값(빈 칸)으로 되돌려 저장하면 서버도 비어야 한다. */
async function clearScoreAndSave(page: Page, entryId: string) {
  await score(page).fill("");
  await expect(unsavedMark(page)).toBeVisible();
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  await expect(score(page)).toHaveValue("");
  await expect(unsavedMark(page)).toHaveCount(0);
  await expect(button(page, "저장")).toBeDisabled();
  expect(await stored(entryId)).toMatchObject({ score: null });
}

test("확인하지 못한 총점: 처리됐는데 모를 때 총점을 되돌려 저장하면 서버도 되돌아간다", async ({ page }) => {
  const { entry } = await start(page);
  await score(page).fill("7");
  await timeOutTwice(page, ENTRY_URL, "PATCH", pressSave(page));
  await expect(panel(page)).toHaveText(SAVE_UNKNOWN);
  expect(await stored(entry.id)).toMatchObject({ score: 7 });
  await clearScoreAndSave(page, entry.id);
});

test("확인하지 못한 총점: 저장되지 않았다고 읽힌 옛 요청이 늦게 처리돼도, 총점을 되돌려 저장할 수 있다", async ({ page }) => {
  const { entry } = await start(page);
  await score(page).fill("7");
  await timeOut(page, await neverAnswer(page, ENTRY_URL, false, "PATCH"), pressSave(page));
  await expect(panel(page)).toHaveText(NOT_SAVED);
  await writeElsewhere(entry.id, { score: 7 }); // 늦게 닿은 옛 요청의 결과
  await clearScoreAndSave(page, entry.id);
});

test("확인하지 못한 총점: 되돌려 저장할 때 다른 곳에서 총점이 바뀌어 있으면 덮지 않고 알린다", async ({ page }) => {
  const { entry } = await start(page);
  await score(page).fill("7");
  await opinion(page).fill(OPINION);
  await writeElsewhere(entry.id, { score: 9 });
  await timeOut(page, await neverAnswer(page, ENTRY_URL, false, "PATCH"), pressSave(page));
  await expect(panel(page)).toHaveText(NOT_SAVED);
  await score(page).fill("");
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText("다른 곳에서 총점이 바뀌어 저장하지 않았습니다. 바뀐 총점을 확인해 주세요.");
  await expect(score(page)).toHaveValue("9");
  await expect(opinion(page)).toHaveValue(OPINION);
  expect(await stored(entry.id)).toMatchObject({ score: 9, opinion: null });
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  expect(await stored(entry.id)).toMatchObject({ score: 9, opinion: OPINION });
});

test("확인하지 못한 총점: 되돌린 저장도 답을 못 받고 첫 요청이 늦게 처리돼도, 다시 저장하면 되돌아간다", async ({ page }) => {
  const { entry } = await start(page);
  await score(page).fill("7");
  await timeOut(page, await neverAnswer(page, ENTRY_URL, false, "PATCH"), pressSave(page));
  await expect(panel(page)).toHaveText(NOT_SAVED);
  await score(page).fill("");
  await timeOutTwice(page, ENTRY_URL, "PATCH", pressSave(page), false);
  await expect(panel(page)).toHaveText(SAVE_UNKNOWN);
  await writeElsewhere(entry.id, { score: 7 }); // 늦게 닿은 첫 요청의 결과
  await clearScoreAndSave(page, entry.id);
});

test("채점 완료: 이미 학생 손에 돌아간 기록이면 알리고 최신 상태를 보인다", async ({ page }) => {
  const { entry } = await start(page);
  const db = createTestDb();
  await db.sheetEntry.update({ where: { id: entry.id }, data: { status: "draft", submittedAt: null, score: 9, version: { increment: 1 } } });
  await db.$disconnect();
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText("학생이 제출한 기록만 채점 완료로 바꿀 수 있습니다.");
  await expect(status(page)).not.toHaveText("제출");
  await expect(button(page, "채점 완료")).toBeDisabled();
  await expect(score(page)).toHaveValue("9");
  await expect(unsavedMark(page)).toHaveCount(0);
});

test("기록 완료(관찰기록 표): 서버에 들어갔는데 답이 없으면 다시 읽어 확인한다", async ({ page }) => {
  const { entry } = await start(page);
  const db = createTestDb();
  await db.sheetTemplate.update({ where: { id: entry.templateId }, data: { schemaJson: { ...gradingSchema, columns: gradingSchema.columns.filter((c) => c.teacherOnly) } } });
  await db.sheetEntry.update({ where: { id: entry.id }, data: { status: "draft", submittedAt: null, dataJson: { rows: [] } } });
  await db.$disconnect();
  await page.reload();
  await hydrated(page);
  await write(page);
  await timeOut(page, await neverAnswer(page, GRADE_URL, true), () => button(page, "기록 완료").click());
  await expect(panel(page)).toHaveText("기록 완료로 바꿨습니다.");
  await expect(button(page, "기록 완료")).toBeDisabled();
  await expectInputs(page);
  expect(await stored(entry.id)).toMatchObject({ status: "graded", score: 7, opinion: OPINION });
});

test("502로 보이지만 처리된 점수 저장·채점 완료·재작성 허용·메모 저장은 성공으로 보인다", async ({ page }) => {
  const { entry, dialog, box } = await start(page);
  await write(page);
  await gatewayError(page, ENTRY_URL, "PATCH");
  await button(page, "저장").click();
  await expect(panel(page)).toHaveText(SAVED);
  await expect(unsavedMark(page)).toHaveCount(0);

  await gatewayError(page, GRADE_URL, "POST");
  await button(page, "채점 완료").click();
  await expect(panel(page)).toHaveText(GRADED);

  await page.getByRole("button", { name: "1번째 행 소감 메모 달기" }).click();
  await box.fill("502 메모");
  await gatewayError(page, /\/entries\/[^/]+\/notes$/, "POST");
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "1번째 행 소감 메모 보기·고치기" })).toBeVisible();

  await openReopen(page);
  await gatewayError(page, REOPEN_URL, "POST");
  await confirmReopen(page).click();
  await expect(confirmDialog(page)).toHaveCount(0);
  await expect(panel(page)).toHaveText(REOPENED);
  await expectInputs(page);
  expect(await stored(entry.id)).toMatchObject({ status: "draft", score: 7, opinion: OPINION });
});
