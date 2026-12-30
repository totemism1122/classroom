import { expect, test, type Page, type Route } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { expectSaved, loginStudent, openGrid, readEntry, seedSheetCourse } from "./support/sheets";

// 이슈 319: 「제출」을 누른 때부터 끝날 때까지 표를 잠근다. 그 사이에 친 글이 버려지거나 제출이 충돌로 거부되지 않게 한다.

const nameOf = (page: Page, row: number) => page.getByLabel(`${row}번째 행 이름`, { exact: true });
const submit = (page: Page) => page.getByRole("button", { name: "제출" });
const submittingNotice = (page: Page) => page.getByRole("status").filter({ hasText: "제출하는 중입니다." }); // 빈 상자는 늘 있고 글만 바뀐다

const DOUBT_HEAD = "제출됐는지 확인하지 못했습니다. 이미 제출됐다면 지금부터 쓰는 글은 저장되지 않습니다.";
const DOUBT = `${DOUBT_HEAD} 새로 고쳐 확인한 뒤 이어 써 주세요.`;
const DOUBT_OFFLINE = `${DOUBT_HEAD} 인터넷이 연결되면 확인한 뒤 이어 써 주세요.`;

/** 제출 요청을 `release()`까지 붙잡는다. 서버가 먼저 처리하고 답만 늦는 경우다. */
async function holdSubmit(page: Page) {
  let arrived = () => {};
  let release = () => {};
  const held = new Promise<void>((resolve) => (arrived = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/submit", async (route) => {
    const response = await route.fetch();
    arrived();
    await gate;
    await route.fulfill({ response });
  });
  return { held, release };
}

async function openFilled(page: Page) {
  const seed = await seedSheetCourse(1);
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await nameOf(page, 1).fill("가");
  await nameOf(page, 2).fill("나");
  page.on("dialog", (dialog) => void dialog.accept());
  return { seed, student, entry: () => readEntry(seed.assessmentId, student.id) };
}

test("제출 응답을 기다리는 동안 표가 잠기고, 누르기 직전에 치던 글까지 제출된다", async ({ page }) => {
  const { entry } = await openFilled(page);
  const gate = await holdSubmit(page);
  await nameOf(page, 2).fill("누르기 직전에 친 글"); // 저장을 기다리지 않고 바로 누른다
  await submit(page).click();
  await gate.held;

  await expect(submittingNotice(page)).toBeVisible();
  for (const field of [nameOf(page, 1), page.getByLabel("1번째 행 점수"), page.getByLabel("1번째 행 날짜"), page.getByLabel("1번째 행 등급"), page.getByLabel("1번째 행 확인"), page.getByRole("button", { name: /1번째 행 소감/ })]) {
    await expect(field).toBeDisabled();
  }
  gate.release();
  await expect(page.getByTestId("submit-message")).toContainText("제출했습니다");
  await expect(submittingNotice(page)).toHaveCount(0);
  await expect(page.getByTestId("discard-notice")).toHaveCount(0);
  await expect(nameOf(page, 2)).toHaveValue("누르기 직전에 친 글");
  expect(JSON.stringify((await entry())!.dataJson)).toContain("누르기 직전에 친 글");
});

test("한글을 조합하는 중에 눌러도 조합하던 글자까지 제출된다", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "조합 입력은 Chromium의 CDP로만 만들 수 있다.");
  const { entry } = await openFilled(page);
  const name = nameOf(page, 2);
  await name.click();
  await name.press("End");
  const ime = await context.newCDPSession(page);
  await ime.send("Input.imeSetComposition", { text: "한", selectionStart: 1, selectionEnd: 1 });
  await submit(page).click();
  await expect(page.getByTestId("submit-message")).toContainText("제출했습니다");
  await expect(name).toHaveValue("나한");
  expect(JSON.stringify((await entry())!.dataJson)).toContain("나한");
});

test("제출이 거부되면 서버의 까닭을 보이고 다시 쓸 수 있으며 초점이 「제출」에 온다", async ({ page }) => {
  await openFilled(page);
  await expectSaved(page);
  await page.route("**/submit", (route) => route.fulfill({ status: 423, contentType: "application/json", body: JSON.stringify({ error: { code: "tab_closed", message: "지금은 제출할 수 없습니다." } }) }));
  await submit(page).click();
  await expect(page.getByTestId("submit-message")).toHaveText("지금은 제출할 수 없습니다.");
  await expect(submit(page)).toBeFocused();
  await expect(nameOf(page, 1)).toHaveValue("가");
  await nameOf(page, 1).fill("다시 쓴 글");
  await expectSaved(page);
});

test("제출 응답이 없으면 30초 뒤에 풀리고 쓴 글이 남는다", async ({ page }) => {
  await page.clock.install();
  await openFilled(page);
  await page.clock.fastForward(3_000);
  await expectSaved(page);
  let arrived = () => {};
  const held = new Promise<void>((resolve) => (arrived = resolve));
  await page.route("**/submit", () => arrived()); // 답하지 않는다
  await submit(page).click();
  await held;
  await expect(nameOf(page, 1)).toBeDisabled();
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId("submit-message")).toHaveText(DOUBT);
  await expect(nameOf(page, 1)).toBeEnabled();
  await expect(nameOf(page, 1)).toHaveValue("가");
});

test("답이 없어도 서버가 제출을 처리했으면 제출된 것으로 보인다", async ({ page }) => {
  await page.clock.install();
  const { entry } = await openFilled(page);
  await page.clock.fastForward(3_000);
  await expectSaved(page);
  const gate = await holdSubmit(page);
  await submit(page).click();
  await gate.held;
  await page.clock.fastForward(31_000);
  await expect(page.getByTestId("submit-message")).toContainText("제출했습니다");
  await expect(page.getByTestId("sheet-locked")).toBeVisible();
  expect((await entry())!.status).toBe("submitted");
  gate.release();
});

const lost = {
  "연결이 바로 끊김": (route: Route) => route.abort("connectionreset"),
  "본문 없는 200": (route: Route) => route.fulfill({ status: 200, body: "" }),
  "502": (route: Route) => route.fulfill({ status: 502, body: "" }),
};
for (const [name, answer] of Object.entries(lost)) {
  test(`서버가 제출을 처리한 뒤 답이 유실되면(${name}) 확인해서 잠근다`, async ({ page }) => {
    const { entry } = await openFilled(page);
    await expectSaved(page);
    await page.route("**/submit", async (route) => {
      await route.fetch();
      await answer(route);
    });
    await submit(page).click();
    await expect(page.getByTestId("submit-message")).toHaveText("제출했습니다.");
    await expect(page.getByTestId("sheet-locked")).toBeVisible();
    await expect(nameOf(page, 1)).toBeDisabled();
    expect((await entry())!.status).toBe("submitted");
  });
}

test("다른 곳에서 이미 제출된 기록이면 확인해서 잠근다", async ({ page }) => {
  const { entry } = await openFilled(page);
  await expectSaved(page);
  const { id } = (await entry())!;
  const db = createTestDb();
  try {
    await db.sheetEntry.update({ where: { id }, data: { status: "submitted", submittedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
  await submit(page).click();
  await expect(page.getByTestId("submit-message")).toHaveText("제출했습니다.");
  await expect(nameOf(page, 1)).toBeDisabled();
});

test("끊긴 채 확인하지 못하면 새로 고치라고 하지 않고, 다시 연결되면 확인해 제출됨으로 바꾼다", async ({ page }) => {
  await openFilled(page);
  await expectSaved(page);
  await page.route("**/submit", async (route) => {
    await route.fetch();
    await route.abort("connectionreset");
  });
  const offline = ["**/entries/mine", "**/entries/*"];
  for (const url of offline) await page.route(url, (route) => route.abort("connectionreset"));
  await submit(page).click();
  await expect(page.getByTestId("submit-message")).toHaveText(DOUBT_OFFLINE);
  await nameOf(page, 1).fill("끊긴 채 쓴 글"); // 안내를 읽고도 이어 쓰는 경우
  for (const url of offline) await page.unroute(url);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByTestId("submit-message")).toHaveText("제출했습니다.");
  await expect(nameOf(page, 1)).toBeDisabled();
});

test("확인하지 못한 안내는 다음 저장이 성공하면(제출되지 않았음) 사라진다", async ({ page }) => {
  await openFilled(page);
  await expectSaved(page);
  await page.route("**/submit", (route) => route.abort("connectionreset")); // 서버에 닿지 않았다
  await submit(page).click();
  await expect(page.getByTestId("submit-message")).toHaveText(DOUBT);
  await nameOf(page, 1).fill("이어 쓴 글");
  await expectSaved(page);
  await expect(page.getByTestId("submit-message")).toHaveCount(0);
});

test("저장하지 못해 제출하지 않았다는 안내는 저장되면 사라진다", async ({ page }) => {
  await openFilled(page);
  await expectSaved(page);
  await page.route("**/entries/*", (route) => (route.request().method() === "PATCH" ? route.abort("connectionreset") : route.continue()));
  await nameOf(page, 1).fill("못 보낸 글");
  await submit(page).click();
  await expect(page.getByTestId("submit-message")).toContainText("저장하지 못한 내용이 있어");
  await page.unroute("**/entries/*");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expectSaved(page);
  await expect(page.getByTestId("submit-message")).toHaveCount(0);
});
