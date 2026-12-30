import { expect, test, type Page } from "@playwright/test";
import { expectSaved, loginStudent, openGrid, readEntry, seedSheetCourse } from "./support/sheets";

// 이슈 319: 「제출」을 누른 때부터 끝날 때까지 표를 잠근다. 그 사이에 친 글이 버려지거나 제출이 충돌로 거부되지 않게 한다.

const nameOf = (page: Page, row: number) => page.getByLabel(`${row}번째 행 이름`, { exact: true });
const submit = (page: Page) => page.getByRole("button", { name: "제출" });
const submittingNotice = (page: Page) => page.getByRole("status").filter({ hasText: "제출하는 중입니다." });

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

test("제출이 실패하면 쓴 글이 남고 다시 쓸 수 있으며 초점이 「제출」에 온다", async ({ page }) => {
  await openFilled(page);
  await expectSaved(page);
  await page.route("**/submit", (route) => route.fulfill({ status: 500, body: "" }));
  await submit(page).click();
  await expect(page.getByTestId("submit-message")).toContainText("제출하지 못했습니다");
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
  await expect(page.getByTestId("submit-message")).toContainText("제출했는지 확인하지 못했습니다");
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
