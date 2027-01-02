import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { answerDuringNextInput } from "./support/held-answer";
import { editSchema, expectSaved, loginStudent, openGrid, readEntry, seedSheetCourse, setTemplate, type SheetSeed } from "./support/sheets";

// 이슈 340, ADR 0040 7절: 1024px 이상에서 표 오른쪽의 쓰기 칸. 펼친 상태의 저장·오프라인·제출·템플릿 바뀜을 잰다. iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.

test.describe.configure({ timeout: 120_000 });

const pane = (page: Page) => page.getByRole("region", { name: "쓰기 칸", exact: true });
const cell = (page: Page, row: number, label: string) => page.getByLabel(`${row}번째 행 ${label}`, { exact: true });
const written = (page: Page, row: number, label: string) => page.getByLabel(`쓰기 칸 ${row}행 ${label}`, { exact: true });
const longCell = (page: Page, row: number) => page.getByRole("button", { name: new RegExp(`^${row}번째 행 소감 \\(`) });
const next = (page: Page) => pane(page).getByRole("button", { name: "다음 행" });
const previous = (page: Page) => pane(page).getByRole("button", { name: "앞 행" });
/** 저장 요청. 자동 저장의 2초를 기다리지 않고 나가는지 볼 때는 `timeout`을 그보다 짧게 준다. */
const saving = (page: Page) => page.waitForRequest((r) => r.method() !== "GET" && /\/(entries\/[^/]+|templates\/[^/]+\/entry)$/.test(r.url()), { timeout: 1200 });
/** 화상 키보드를 흉내 낸다: 보이는 영역의 높이와 윗변. 인자가 없으면 내린다. */
const keyboard = (page: Page, box?: { height: number; offsetTop?: number }) =>
  page.evaluate((box) => {
    const vv = window.visualViewport!;
    if (box) {
      Object.defineProperty(vv, "height", { configurable: true, get: () => box.height });
      Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => box.offsetTop ?? 0 });
    } else {
      delete (vv as unknown as { height?: number }).height;
      delete (vv as unknown as { offsetTop?: number }).offsetTop;
    }
    vv.dispatchEvent(new Event("resize"));
  }, box ?? null);
const focusInPlace = (page: Page, label: string) => written(page, 1, label).evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }));
const heading = (page: Page) => pane(page).getByRole("heading");
const fold = (page: Page) => page.getByRole("button", { name: "표만 보기" });
const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName);

async function open(page: Page, seed: SheetSeed, mode: "assessment" | "portfolio" = "assessment") {
  await loginStudent(page, seed.students[0].code, seed.courseId, { writePane: true });
  await openGrid(page, seed.courseId, mode, mode === "assessment" ? seed.assessmentId : seed.portfolioId);
}

const saved = async (seed: SheetSeed, templateId = seed.assessmentId) =>
  ((await readEntry(templateId, seed.students[0].id))?.dataJson as { rows: { id: string; cells: Record<string, unknown> }[] } | undefined)?.rows.map((r) => r.cells);

test("필수 칸이 빈 첫 행이 초점 없이 열리고, 표를 누르면 그 행이 열리며 두 곳의 값은 같다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await expect(heading(page)).toHaveText("1행");
  expect(await focused(page)).toBe("BODY");
  const table = (await page.getByTestId("sheet-scroll").boundingBox())!;
  const box = (await pane(page).boundingBox())!;
  expect(box.width).toBe(384);
  expect(box.x).toBeGreaterThanOrEqual(table.x + table.width);

  await cell(page, 1, "이름").fill("가나다");
  await expect(written(page, 1, "이름")).toHaveValue("가나다");
  await expect(heading(page)).toHaveText("1행"); // 필수 칸이 찼다고 다른 행으로 옮겨 가지 않는다
  await expectSaved(page);
  await page.reload();
  await expect(heading(page)).toHaveText("2행"); // 1행은 필수 칸을 채웠다
  expect(await focused(page)).toBe("BODY");
  await cell(page, 1, "점수").click();
  await expect(heading(page)).toHaveText("1행");
  await expect(cell(page, 1, "점수")).toBeFocused(); // 표에서 바로 쓰는 것은 그대로다
  await written(page, 1, "점수").fill("85");
  await expect(cell(page, 1, "점수")).toHaveValue("85");
  await written(page, 1, "날짜").fill("2026-03-05");
  await written(page, 1, "등급").selectOption("중");
  await written(page, 1, "확인").check();
  await expect(cell(page, 1, "날짜")).toHaveValue("2026-03-05");
  await expect(cell(page, 1, "등급")).toHaveValue("중");
  await expect(cell(page, 1, "확인")).toBeChecked();
  await expectSaved(page);
  expect(await saved(seed)).toEqual([{ name: "가나다", score: 85, day: "2026-03-05", grade: "중", done: true }]);

  // 초점만 가도(누르지 않고) 그 행이 열린다
  await cell(page, 2, "이름").focus();
  await expect(heading(page)).toHaveText("2행");

  // 사진·문항은 지금의 창을 연다
  await written(page, 2, "사진 (사진 창 열기), 사진 없음").click();
  await expect(page.getByRole("dialog")).toContainText("2번째 행 사진");
});

test("긴 글 칸을 누르면 창 대신 쓰기 칸의 글 상자로 가고, 행을 바꿔도 저장되며 글이 섞이지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await longCell(page, 2).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(heading(page)).toHaveText("2행");
  await expect(written(page, 2, "소감")).toBeFocused();
  await page.keyboard.type("둘째 행의 글");
  await expect(longCell(page, 2)).toContainText("둘째 행의 글");

  await pane(page).getByRole("button", { name: "앞 행" }).click();
  await expect(heading(page)).toHaveText("1행");
  await expect(written(page, 1, "소감")).toHaveValue("");
  await expect(previous(page)).toBeDisabled();
  await written(page, 1, "소감").fill("첫 행의 글");
  await pane(page).getByRole("button", { name: "다음 행" }).click();
  await expect(written(page, 2, "소감")).toHaveValue("둘째 행의 글");
  await expect(pane(page).getByRole("button", { name: "다음 행" })).toBeDisabled();

  await expectSaved(page);
  await expect.poll(() => saved(seed)).toEqual([{ memo: "첫 행의 글" }, { memo: "둘째 행의 글" }]);

  // 긴 글을 쓰던 채로 표의 다른 행을 누른다
  await written(page, 2, "소감").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" 이어서");
  await longCell(page, 1).click();
  await expect(written(page, 1, "소감")).toBeFocused();
  await expect(written(page, 1, "소감")).toHaveValue("첫 행의 글");
  await expect.poll(() => saved(seed)).toEqual([{ memo: "첫 행의 글" }, { memo: "둘째 행의 글 이어서" }]);

  // 키보드로 표의 긴 글 단추에서 Enter를 눌러도 같다. 표에서 들어가면 긴 글 창처럼 글 끝에서 이어 쓴다
  await longCell(page, 2).focus();
  await page.keyboard.press("Enter");
  await expect(written(page, 2, "소감")).toBeFocused();
  await page.keyboard.type("!");
  await expect(written(page, 2, "소감")).toHaveValue("둘째 행의 글 이어서!");
});

test("한글을 조합하는 중에 값이 되돌아가지 않고, 조합 중에 행을 바꿔도 글이 남는다", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "조합 입력은 Chromium의 CDP로만 만들 수 있다");
  const seed = await seedSheetCourse();
  await open(page, seed);
  await written(page, 1, "소감").click();
  const ime = await context.newCDPSession(page);
  const compose = (text: string) => ime.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  await compose("ㅎ");
  await compose("하");
  await compose("한");
  await expect(written(page, 1, "소감")).toHaveValue("한");
  await expectSaved(page); // 저장이 돌아와도 조합이 이어진다
  await compose("핝");
  await ime.send("Input.insertText", { text: "한" });
  await compose("ㄱ");
  await compose("그");
  await compose("글");
  await expect(written(page, 1, "소감")).toHaveValue("한글");
  await pane(page).getByRole("button", { name: "다음 행" }).click();
  await expect(written(page, 2, "소감")).toHaveValue("");
  await expect.poll(() => saved(seed)).toEqual([{ memo: "한글" }]);
});

test("긴 글 상자에서 서버 답이 오는 순간에 넣은 글자가 빠지지 않는다 (이슈 241)", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await written(page, 1, "소감").fill("가");
  await expectSaved(page);

  await answerDuringNextInput(page, `/api/courses/${seed.courseId}/access`);
  await page.keyboard.insertText("새");

  await expect(written(page, 1, "소감")).toHaveValue("가새");
  await expect.poll(() => saved(seed)).toEqual([{ memo: "가새" }]);
});

test("쓰는 중에 열이 없어지면 글을 떼어 보관해 알린다 (이슈 205)", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await cell(page, 1, "이름").fill("처음");
  await expectSaved(page);
  await setTemplate(seed.assessmentId, { dropColumn: "memo" });
  await written(page, 1, "소감").fill("없어진 열에 쓴 긴 글");
  const dropped = page.getByTestId("dropped-values");
  await expect(dropped.getByRole("textbox")).toHaveValue("없어진 열에 쓴 긴 글", { timeout: 20_000 });
  await expect(dropped).toContainText("1번째 행 소감");
  await expect(dropped).toBeFocused();
  await expect(written(page, 1, "소감")).toHaveCount(0);
  await expectSaved(page);
});

test("쓰는 중에 행이 없어지면 글을 떼어 보관하고, 남은 행을 연다 (이슈 205)", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await cell(page, 1, "이름").fill("처음");
  await expectSaved(page);
  await setTemplate(seed.assessmentId, { rowCount: 1 });
  await longCell(page, 2).click();
  await written(page, 2, "소감").fill("없어진 행에 쓴 긴 글");
  const dropped = page.getByTestId("dropped-values");
  await expect(dropped.getByRole("textbox")).toHaveValue("없어진 행에 쓴 긴 글", { timeout: 20_000 });
  await expect(dropped).toContainText("2번째 행 소감");
  await expect(heading(page)).toHaveText("1행");
  await expect(written(page, 1, "소감")).toHaveValue("");
});

test("내가 행을 지우면 떼어 낸 글로 남기지 않고, 행이 없으면 안내한다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await editSchema(seed.portfolioId, (schema) => {
    schema.columns.push({ key: "review", label: "감상", type: "long_text" });
  });
  await open(page, seed, "portfolio");
  await expect(pane(page)).toContainText("행이 없습니다");
  await page.getByRole("button", { name: "행 추가" }).click();
  await expect(heading(page)).toHaveText("1행");
  await written(page, 1, "감상").fill("지울 글");
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "1번째 행 삭제" }).dispatchEvent("click"); // iPad Safari는 누른 단추에 초점을 주지 않는다
  await expect(pane(page)).toContainText("행이 없습니다");
  await expectSaved(page);
  await expect(page.getByTestId("dropped-values")).toHaveCount(0);
});

test("오프라인에서 쓴 글이 연결이 돌아오면 저장된다", async ({ page, context }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await context.setOffline(true);
  await written(page, 1, "소감").fill("끊긴 동안 쓴 글");
  await expect(page.getByTestId("save-status")).toHaveAttribute("data-state", "offline");
  await expect(longCell(page, 1)).toContainText("끊긴 동안 쓴 글");
  await context.setOffline(false);
  await expectSaved(page);
  await expect.poll(() => saved(seed)).toEqual([{ memo: "끊긴 동안 쓴 글" }]);
});

test("제출하면 쓰기 칸은 읽기 전용이고, 표의 행(잠긴 긴 글 단추 포함)을 누르면 그 행을 읽는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await cell(page, 1, "이름").fill("가");
  await cell(page, 2, "이름").fill("나");
  await longCell(page, 2).click();
  await written(page, 2, "소감").fill("둘째 행의 긴 글\n둘째 줄");
  await longCell(page, 1).click();
  await written(page, 1, "소감").fill("첫 행의 긴 글");
  page.on("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "제출" }).click();
  await expect(page.getByTestId("sheet-locked")).toBeVisible();

  await expect(longCell(page, 2)).toBeDisabled();
  await longCell(page, 2).click({ force: true });
  await expect(heading(page)).toHaveText("2행");
  await expect(written(page, 2, "소감")).toHaveValue("둘째 행의 긴 글\n둘째 줄");
  await expect(written(page, 2, "소감")).not.toBeEditable();
  await expect(written(page, 2, "이름")).toBeDisabled();
  await cell(page, 1, "점수").click({ force: true }); // 잠긴 입력칸 자리를 눌러도 같다
  await expect(heading(page)).toHaveText("1행");
  await expect(written(page, 1, "소감")).toHaveValue("첫 행의 긴 글");
});

test("「표만 보기」로 접으면 긴 글 창에서 쓰고 기기에 기억하며, 접을 때 쓰던 글을 잃지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await expect(fold(page)).toHaveAttribute("aria-pressed", "false");
  await written(page, 1, "소감").fill("접기 전에 쓴 글");
  await fold(page).click();
  await expect(fold(page)).toHaveAttribute("aria-pressed", "true");
  await expect(pane(page)).toHaveCount(0);
  await expect(longCell(page, 1)).toContainText("접기 전에 쓴 글");
  await longCell(page, 1).click();
  await expect(page.getByRole("dialog").getByRole("textbox")).toHaveValue("접기 전에 쓴 글");
  await page.getByRole("dialog").getByRole("button", { name: "완료" }).click();
  await expectSaved(page);

  await page.reload();
  await expect(fold(page)).toHaveAttribute("aria-pressed", "true");
  await expect(longCell(page, 1)).toBeEnabled();
  await expect(pane(page)).toHaveCount(0);
  await fold(page).click();
  await expect(written(page, 1, "소감")).toHaveValue("접기 전에 쓴 글");
  await page.reload();
  await expect(written(page, 1, "소감")).toHaveValue("접기 전에 쓴 글");
});

test("localStorage를 못 쓰는 기기에서도 쓰기 칸이 열리고 접힌다", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("denied", "SecurityError");
      },
    });
  });
  const seed = await seedSheetCourse();
  await open(page, seed);
  await expect(pane(page)).toBeVisible();
  await fold(page).click();
  await expect(pane(page)).toHaveCount(0);
});

test("1023px 이하는 지금과 같고, 쓰던 중에 좁아져도 글이 남는다. 서버 HTML에는 쓰기 칸이 없다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  expect(await (await page.request.get(`/courses/${seed.courseId}/assessment/${seed.assessmentId}`)).text()).not.toContain("쓰기 칸");
  await written(page, 1, "소감").click();
  await page.keyboard.type("넓을 때 쓴 글");
  await page.setViewportSize({ width: 1023, height: 768 });
  await expect(pane(page)).toHaveCount(0);
  await expect(fold(page)).toBeHidden();
  await expect(longCell(page, 1)).toContainText("넓을 때 쓴 글");
  await expect.poll(() => saved(seed)).toEqual([{ memo: "넓을 때 쓴 글" }]);
  await longCell(page, 1).click();
  await expect(page.getByRole("dialog").getByRole("textbox")).toHaveValue("넓을 때 쓴 글");
  await page.getByRole("dialog").getByRole("button", { name: "완료" }).click();
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(written(page, 1, "소감")).toHaveValue("넓을 때 쓴 글");
});

test("인쇄에는 쓰기 칸이 나오지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await expect(pane(page)).toBeVisible();
  await page.emulateMedia({ media: "print" });
  await expect(pane(page)).toBeHidden();
  await expect(fold(page)).toBeHidden();
});

/** 칸이 많은 수행평가: 긴 글 여섯과 날짜·고르는 칸. */
async function manyColumns(page: Page, change: { rowCount?: number } = {}) {
  const seed = await seedSheetCourse();
  await editSchema(seed.assessmentId, (schema) => {
    for (let n = 1; n <= 5; n++) schema.columns.push({ key: `long${n}`, label: `서술 ${n}`, type: "long_text" });
  });
  if (change.rowCount) await setTemplate(seed.assessmentId, change);
  await open(page, seed);
  return seed;
}

/** 쓰는 칸이 보이는 영역(첫 줄 아래와 offsetTop 가운데 아래쪽부터 offsetTop+height까지)에 얼마나 들어 있는가 */
const within = async (page: Page, label: string, { height, offsetTop = 0 }: { height: number; offsetTop?: number }) => {
  const field = (await written(page, 1, label).boundingBox())!;
  const name = (await pane(page).getByText(label, { exact: true }).boundingBox())!;
  const style = await written(page, 1, label).evaluate((el) => ({ pad: parseFloat(getComputedStyle(el).paddingTop), line: parseFloat(getComputedStyle(el).lineHeight) }));
  const top = Math.max(48, offsetTop);
  const bottom = offsetTop + height;
  const lines = (Math.min(field.y + field.height - style.pad, bottom) - Math.max(field.y + style.pad, top)) / style.line;
  return { top: name.y - top, lines };
};
const expectWritable = async (page: Page, label: string, box: { height: number; offsetTop?: number }) => {
  const message = `${label} ${box.height} ${box.offsetTop ?? 0}`;
  await expect.poll(async () => (await within(page, label, box)).lines, { message }).toBeGreaterThanOrEqual(3);
  expect((await within(page, label, box)).top, message).toBeGreaterThanOrEqual(0);
};

test("칸이 많은 행은 쓰기 칸 안에서 스크롤하고 앞 행·다음 행은 늘 보인다. 하단 안내가 가리지 않는다", async ({ page }) => {
  const seed = await manyColumns(page, { rowCount: 12 }); // 페이지도 밀 수 있게
  await expect(next(page)).toBeInViewport({ ratio: 1 });
  const pageTop = await page.evaluate(() => window.scrollY);
  await written(page, 1, "서술 5").focus();
  await expect(written(page, 1, "서술 5")).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(pageTop); // 쓰기 칸이 스크롤하고 페이지는 밀지 않는다

  // 로그인이 끝났다는 하단 안내가 뜬 상태
  const db = createTestDb();
  try {
    await db.session.updateMany({ where: { studentId: seed.students[0].id }, data: { revokedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
  await page.evaluate(() => window.dispatchEvent(new Event("online"))); // 화면의 시간 확인을 당긴다
  const notice = page.getByTestId("bottom-notices");
  await expect(notice.getByTestId("login-ended")).toBeVisible();
  for (const end of [false, true]) {
    if (end) await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const box = (await notice.boundingBox())!;
    for (const name of ["앞 행", "다음 행"]) {
      const button = (await pane(page).getByRole("button", { name }).boundingBox())!;
      expect(button.x >= box.x + box.width || button.y + button.height <= box.y, `${name} ${end}`).toBe(true);
    }
    await next(page).click({ trial: true });
  }
  // 안내의 윗변보다 아래에 걸친 곳에 키보드 초점이 가도 페이지를 밀지 않는다
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))); // 쓰기 칸이 높이를 다시 잡는다
  await focusInPlace(page, "서술 5");
  await next(page).evaluate((el: HTMLElement) => el.focus({ preventScroll: true }));
  const low = (await next(page).boundingBox())!;
  expect(low.y + low.height).toBeGreaterThan((await notice.boundingBox())!.y);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

for (const box of [{ height: 380 }, { height: 340 }, { height: 340, offsetTop: 200 }, { height: 340, offsetTop: 300 }, { height: 340, offsetTop: 400 }]) {
  test(`키보드가 올라와 높이 ${box.height}·윗변 ${box.offsetTop ?? 0}만 보여도 쓰는 칸의 이름과 글 상자 세 줄 이상이 보인다`, async ({ page }) => {
    await manyColumns(page);
    for (const label of ["소감", "서술 5"]) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await focusInPlace(page, label);
      await keyboard(page, box);
      await expectWritable(page, label, box);
      await keyboard(page);
      await written(page, 1, label).blur();
    }
    // 키보드가 이미 올라온 채 칸을 옮겨도 같다
    await keyboard(page, box);
    await focusInPlace(page, "소감");
    await expectWritable(page, "소감", box);
    await focusInPlace(page, "서술 5");
    await expectWritable(page, "서술 5", box);
  });
}

/**
 * iPadOS Safari의 화상 키보드(실기기에서 잰 관계): pageTop은 늘 scrollY와 같고 offsetTop은 그와 따로 커진다. innerHeight는 출렁이고 clientHeight는 그대로다.
 * client 좌표는 보이는 영역이 기준이라 fixed의 top은 화면에서 top − offsetTop에 보인다. 그래서 fixed 상자의 top이 offsetTop~offsetTop+height이면 화면에 있다.
 */
const ipadKeyboard = (page: Page, innerHeight: number) =>
  page.evaluate((innerHeight) => {
    const vv = window.visualViewport!;
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => innerHeight });
    Object.defineProperty(vv, "height", { configurable: true, get: () => 266 });
    Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 316 });
    Object.defineProperty(vv, "pageTop", { configurable: true, get: () => window.scrollY });
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("scroll"));
  }, innerHeight);
const frames = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const pageHeight = (page: Page) => page.evaluate(() => document.documentElement.scrollHeight);

test("iPadOS의 키보드(innerHeight가 출렁임)에서도 쓰는 칸은 키보드 위에 있고, 쳐도 움직이지 않으며, 문서는 길어지지 않는다", async ({ page }) => {
  await manyColumns(page);
  const before = (await pane(page).boundingBox())!;
  const height = await pageHeight(page);
  const table = await page.getByRole("table").boundingBox();
  const box = { height: 266, offsetTop: 316 };
  await focusInPlace(page, "소감");
  for (const innerHeight of [420, 581, 284, 558]) {
    await ipadKeyboard(page, innerHeight);
    await frames(page);
    await expectWritable(page, "소감", box);
    expect(await pageHeight(page), `innerHeight ${innerHeight}`).toBe(height);
    expect((await page.getByRole("table").boundingBox())!.width).toBe(table!.width); // 자리를 지켜 표가 넓어지지 않는다
  }
  const at = (await pane(page).boundingBox())!;
  expect(at.y + at.height).toBeLessThanOrEqual(316 + 266);
  await written(page, 1, "소감").pressSequentially("여러 글자를 친다");
  await page.evaluate(() => window.scrollBy(0, 100)); // 키보드가 있는 동안 페이지를 밀어도 그대로다
  await ipadKeyboard(page, 284);
  await frames(page);
  expect(await pane(page).boundingBox()).toEqual(at);
  expect(await pageHeight(page)).toBe(height);

  await page.evaluate(() => {
    const vv = window.visualViewport!;
    delete (vv as unknown as { height?: number }).height;
    delete (vv as unknown as { offsetTop?: number }).offsetTop;
    delete (vv as unknown as { pageTop?: number }).pageTop;
    delete (window as unknown as { innerHeight?: number }).innerHeight;
    window.innerHeight ??= document.documentElement.clientHeight;
    window.scrollTo(0, 0);
    vv.dispatchEvent(new Event("resize"));
  });
  await expect.poll(() => pane(page).boundingBox()).toEqual(before);
});

test("두 손가락으로 확대해 보이는 높이가 줄어든 것은 키보드로 보지 않는다", async ({ page }) => {
  await manyColumns(page);
  await focusInPlace(page, "소감");
  const before = (await pane(page).boundingBox())!;
  await page.evaluate(() => {
    const vv = window.visualViewport!;
    Object.defineProperty(vv, "height", { configurable: true, get: () => 384 });
    Object.defineProperty(vv, "offsetTop", { configurable: true, get: () => 300 });
    Object.defineProperty(vv, "scale", { configurable: true, get: () => 2 });
    vv.dispatchEvent(new Event("resize"));
  });
  await frames(page);
  expect(await pane(page).boundingBox()).toEqual(before);
});

test("쓰기 칸이 첫 줄 아래에 붙어 있으면 키보드가 움직이거나 칸을 옮겨도 페이지는 밀리지 않는다", async ({ page }) => {
  await manyColumns(page);
  await focusInPlace(page, "소감");
  await keyboard(page, { height: 340 });
  await page.evaluate(() => window.scrollBy(0, 150));
  await expect.poll(async () => Math.round((await pane(page).boundingBox())!.y)).toBe(48);
  const at = await page.evaluate(() => window.scrollY);
  for (const label of ["서술 1", "서술 5", "소감"]) {
    await focusInPlace(page, label);
    await keyboard(page, { height: 340 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await page.evaluate(() => window.scrollY), label).toBe(at);
  }
});

test.describe("iPad의 날짜 칸·고르는 칸 (이슈 328)", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const supports = CSS.supports.bind(CSS) as (...args: string[]) => boolean;
      CSS.supports = ((...args: string[]) => args[0] === "-webkit-touch-callout" || supports(...args)) as typeof CSS.supports;
      const seen = window as unknown as { pickers: number };
      seen.pickers = 0;
      document.addEventListener("focusin", (event) => {
        const target = event.target;
        if (target instanceof HTMLSelectElement || (target instanceof HTMLInputElement && target.type === "date")) seen.pickers++;
      });
    });
  });

  test("긴 글에서 Tab(다음)으로 지나가면 감싼 칸이 초점을 받고 빈 날짜 칸은 비어 있다", async ({ page }) => {
    const seed = await seedSheetCourse();
    await open(page, seed);
    await expect(written(page, 1, "날짜")).toHaveAttribute("tabindex", "-1");
    await expect(written(page, 1, "등급")).toHaveAttribute("tabindex", "-1");
    await written(page, 1, "소감").click();
    const stops: string[] = [];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      stops.push((await focused(page))!);
    }
    expect(stops).toContain("쓰기 칸 1행 날짜, 비어 있음");
    expect(stops).toContain("쓰기 칸 1행 등급, 선택");
    expect(await page.evaluate(() => (window as unknown as { pickers: number }).pickers)).toBe(0);
    await expect(written(page, 1, "날짜")).toHaveValue("");
    await expect(cell(page, 1, "날짜")).toHaveValue("");

    // Space로 입력기에 들어가고, 고르면 감싼 칸으로 돌아온다
    const grade = written(page, 1, "등급").locator("xpath=..");
    await grade.focus();
    await page.keyboard.press(" ");
    await expect(written(page, 1, "등급")).toBeFocused();
    await written(page, 1, "등급").selectOption("상");
    await expect(grade).toBeFocused();
    await expectSaved(page);
    expect(await saved(seed)).toEqual([{ grade: "상" }]);
  });
});

test("선생님 메모는 쓰기 칸의 해당 칸 옆에서도 열고, 표의 메모 표시를 누르면 그 행이 열린다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await cell(page, 2, "이름").fill("메모 받을 글");
  await expectSaved(page);
  const db = createTestDb();
  try {
    const entry = await db.sheetEntry.findFirstOrThrow({ where: { templateId: seed.assessmentId, studentId: seed.students[0].id } });
    await db.sheetEntry.update({ where: { id: entry.id }, data: { status: "graded", submittedAt: new Date(), gradedAt: new Date() } }); // 과제의 메모는 채점 완료 뒤에 보인다(결정 D)
    await db.cellNote.create({ data: { entryId: entry.id, studentId: seed.students[0].id, teacherId: seed.teacher.id, rowId: "r2", columnKey: "memo", body: "둘째 행 메모" } });
  } finally {
    await db.$disconnect();
  }
  await page.reload();
  await page.getByRole("button", { name: "2번째 행 소감 선생님 메모 읽기" }).click();
  await expect(page.getByRole("dialog")).toContainText("둘째 행 메모");
  await page.keyboard.press("Escape");
  await expect(heading(page)).toHaveText("2행");
  await pane(page).getByRole("button", { name: "쓰기 칸 2행 소감 선생님 메모 읽기" }).click();
  await expect(page.getByRole("dialog")).toContainText("둘째 행 메모");
});

/** 감상(긴 글) 열이 있는 포트폴리오에 책 제목을 쓴 다섯 행. */
async function fiveRows(page: Page) {
  const seed = await seedSheetCourse();
  await editSchema(seed.portfolioId, (schema) => {
    schema.columns.push({ key: "review", label: "감상", type: "long_text" });
  });
  await open(page, seed, "portfolio");
  for (let row = 1; row <= 5; row++) {
    await page.getByRole("button", { name: "행 추가" }).click();
    await cell(page, row, "책 제목").fill(`책 ${row}`);
  }
  await expectSaved(page);
  return seed;
}
const trash = (page: Page, row: number) => page.getByRole("button", { name: `${row}번째 행 삭제` });
/** 쓰기 칸의 글 상자 끝에 이어 쓴다(지금 열린 행) */
async function append(page: Page, text: string) {
  await pane(page)
    .locator("textarea")
    .evaluate((el: HTMLTextAreaElement) => {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  await page.keyboard.type(text);
}

test("쓰기 칸에서 쓰다가 표에서 행을 지우거나 지우기를 취소해도 쓰던 행에 남고, 이어 쓴 글은 그 행에 저장된다", async ({ page }) => {
  const seed = await fiveRows(page);
  await cell(page, 5, "책 제목").click();
  await append(page, "다섯째 감상");

  page.once("dialog", (dialog) => void dialog.dismiss());
  await trash(page, 3).click();
  await expect(heading(page)).toHaveText("5행");
  await append(page, " 하나");

  page.once("dialog", (dialog) => void dialog.accept());
  await trash(page, 3).click();
  await expect(heading(page)).toHaveText("4행");
  await append(page, " 둘");
  await expect(written(page, 4, "책 제목")).toHaveValue("책 5");
  await expectSaved(page);
  await expect
    .poll(() => saved(seed, seed.portfolioId))
    .toEqual([{ book: "책 1" }, { book: "책 2" }, { book: "책 4" }, { book: "책 5", review: "다섯째 감상 하나 둘" }]);

  // 열린 행 자신을 지우면 같은 자리(끝이면 마지막 행)를 연다. 지운 글이 다른 행에 가지 않는다
  page.once("dialog", (dialog) => void dialog.accept());
  await trash(page, 4).click();
  await expect(heading(page)).toHaveText("3행");
  await expect(written(page, 3, "책 제목")).toHaveValue("책 4");
  await expect(page.getByTestId("dropped-values")).toHaveCount(0);
  await expectSaved(page);
  expect(await saved(seed, seed.portfolioId)).toEqual([{ book: "책 1" }, { book: "책 2" }, { book: "책 4" }]);
});

test("창을 닫아 초점이 표의 앞 행 칸으로 돌아가도 쓰기 칸의 행은 그대로다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await cell(page, 1, "이름").focus();
  // iPad Safari는 누른 단추에 초점을 주지 않아 1행의 칸에 초점이 남는다
  await next(page).dispatchEvent("click");
  await expect(heading(page)).toHaveText("2행");
  await written(page, 2, "사진 (사진 창 열기), 사진 없음").dispatchEvent("click");
  await expect(page.getByRole("dialog")).toContainText("2번째 행 사진");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(cell(page, 1, "이름")).toBeFocused();
  await expect(heading(page)).toHaveText("2행");
});

test("숫자 칸의 「되돌렸습니다」 안내는 다른 곳에서 값을 고치면 사라진다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await cell(page, 1, "점수").fill("999");
  await cell(page, 2, "이름").focus();
  const alert = page.getByRole("alert").filter({ hasText: "이전 값으로 되돌렸습니다." });
  await expect(alert).toHaveCount(1);
  await cell(page, 1, "이름").focus();
  await written(page, 1, "점수").fill("50");
  await expect(cell(page, 1, "점수")).toHaveValue("50");
  await expect(alert).toHaveCount(0);
});

test("쓰기 칸에서 범위를 넘겨 쓰고 「다음 행」을 누르면 되돌린 것을 보이고, 다시 누르면 넘어간다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  const alert = pane(page).getByRole("alert").filter({ hasText: "이전 값으로 되돌렸습니다." });
  await written(page, 1, "점수").fill("999");
  await next(page).click();
  await expect(heading(page)).toHaveText("1행");
  await expect(alert).toContainText("100 이하");
  await expect(written(page, 1, "점수")).toHaveValue("");
  await next(page).click();
  await expect(heading(page)).toHaveText("2행");
  await expect(pane(page).getByRole("alert")).toHaveCount(0); // 앞 행의 안내가 따라오지 않는다
});

test("키보드로 끝 행에 닿아 「다음 행」「앞 행」이 꺼져도 초점은 그 단추에 남는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await next(page).focus();
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("2행");
  await expect(next(page)).toBeDisabled();
  await expect(next(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("2행");
  await previous(page).focus();
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("1행");
  await expect(previous(page)).toBeDisabled();
  await expect(previous(page)).toBeFocused();
});

test("펼친 상태의 긴 글 단추는 창을 연다고 말하지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await expect(page.getByRole("button", { name: "1번째 행 소감 (쓰기 칸에서 열기)" })).toBeVisible();
  await expect(page.getByRole("button", { name: /긴 글 편집창 열기/ })).toHaveCount(0);
  await fold(page).click();
  await expect(page.getByRole("button", { name: "1번째 행 소감 (긴 글 편집창 열기)" })).toBeVisible();
});

test("쓰던 칸을 두고 다른 행을 열거나 접으면 자동 저장을 기다리지 않고 바로 저장한다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await written(page, 1, "소감").click();
  let request = saving(page);
  await written(page, 1, "소감").fill("행을 바꾸기 전");
  await next(page).dispatchEvent("click");
  await request;
  await expectSaved(page);

  await written(page, 2, "소감").click();
  request = saving(page);
  await written(page, 2, "소감").fill("접기 전");
  await fold(page).dispatchEvent("click");
  await request;
  await expectSaved(page);
  expect(await saved(seed)).toEqual([{ memo: "행을 바꾸기 전" }, { memo: "접기 전" }]);
});

test("「행 추가」를 누르면 쓰기 칸이 쓰던 칸을 저장하고 새 행을 연다. 초점은 옮기지 않는다", async ({ page }) => {
  const seed = await fiveRows(page);
  await cell(page, 2, "책 제목").click();
  await append(page, "둘째 감상");
  const request = saving(page);
  await page.getByRole("button", { name: "행 추가" }).dispatchEvent("click"); // iPad Safari는 쓰던 칸에 초점이 남는다
  await request;
  await expect(heading(page)).toHaveText("6행");
  await expect(written(page, 6, "감상")).toHaveValue("");
  await expect(written(page, 6, "감상")).not.toBeFocused();
  await expectSaved(page);
  expect((await saved(seed, seed.portfolioId))?.[1]).toEqual({ book: "책 2", review: "둘째 감상" });
});

test("키보드가 보이는 영역의 윗변을 옮기지 않고 올라와도(offsetTop 0) 쓰기 칸의 이름·글 세 줄·행 단추가 그 안에 있다", async ({ page }) => {
  await manyColumns(page);
  await focusInPlace(page, "소감");
  await keyboard(page, { height: 266 });
  await frames(page);
  const head = (await heading(page).boundingBox())!;
  const name = (await pane(page).getByText("소감", { exact: true }).boundingBox())!;
  const field = (await written(page, 1, "소감").boundingBox())!;
  const button = (await next(page).boundingBox())!;
  expect(head.y).toBeGreaterThanOrEqual(48);
  expect(name.y).toBeGreaterThanOrEqual(head.y + head.height);
  const line = await written(page, 1, "소감").evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
  const pad = await written(page, 1, "소감").evaluate((el) => parseFloat(getComputedStyle(el).paddingTop));
  expect(field.y + pad + 3 * line).toBeLessThanOrEqual(button.y); // 단추 줄에 가리지 않는다
  expect(button.y + button.height).toBeLessThanOrEqual(266);
});

// 표의 칸: 보이는 영역의 client 윗변은 offsetTop이 아니라 pageTop − scrollY다(iPadOS는 0). 일반 흐름의 칸은 흉내와 실기기의 client 좌표가 같다.
for (const pane of ["쓰기 칸과 함께", "표만 보기"]) {
  test(`${pane}: iPadOS의 키보드가 올라오면 누른 표 아래쪽 칸이 키보드 위에 보인다`, async ({ page }) => {
    const seed = await seedSheetCourse();
    await setTemplate(seed.assessmentId, { rowCount: 7 });
    await open(page, seed);
    if (pane === "표만 보기") await fold(page).click();
    // iPadOS는 키보드가 있는 동안 문서 끝보다 더 밀 수 있다
    await page.evaluate(() => (document.body.style.paddingBottom = "600px"));
    const target = cell(page, 7, "이름");
    await target.click();
    // Safari가 먼저 칸이 보이게 민 상태
    await target.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 110));
    await ipadKeyboard(page, 489);
    await frames(page);
    const shown = async (message: string) => {
      const box = (await target.boundingBox())!;
      expect(box.y, message).toBeGreaterThanOrEqual(48);
      expect(box.y + box.height, message).toBeLessThanOrEqual(266);
      expect(await target.evaluate((el) => document.elementFromPoint(el.getBoundingClientRect().x + 5, el.getBoundingClientRect().y + el.getBoundingClientRect().height / 2) === el), message).toBe(true);
    };
    await shown("키보드가 올라옴");
    // Safari가 밀지 않은 채 올라와도 같다
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.evaluate(() => window.visualViewport!.dispatchEvent(new Event("resize")));
    await frames(page);
    await shown("밀지 않은 상태");
  });
}

// Safari가 이미 밀어 칸이 보이는 때: 표 상자를 먼저 줄이면 칸이 상자 밖으로 나가고 문서가 짧아져 되밀 수 없다(실기기).
for (const pane of ["쓰기 칸과 함께", "표만 보기"]) {
  test(`${pane}: 누른 표 칸이 이미 키보드 위에 보이면 표 높이도 스크롤도 바꾸지 않고, 키보드를 내리면 표 높이가 돌아온다`, async ({ page }) => {
    const seed = await seedSheetCourse();
    await setTemplate(seed.assessmentId, { rowCount: 7 });
    await open(page, seed);
    if (pane === "표만 보기") await fold(page).click();
    // Safari가 문서 끝보다 더 민 자리를 만든다. 표 쪽을 늘려야 붙은 쓰기 칸이 따라 자라지 않는다
    await page.getByRole("table").evaluate((el) => (el.parentElement!.style.marginBottom = "600px"));
    const target = cell(page, 7, "이름");
    await target.click();
    await frames(page); // 누른 뒤의 화면 맞춤(하단 안내)이 끝난 다음에 민다
    await target.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 110));
    const state = () => page.getByRole("table").evaluate((el) => ({ scrollY: window.scrollY, height: el.parentElement!.offsetHeight, inner: el.parentElement!.scrollTop, maxHeight: el.parentElement!.style.maxHeight }));
    const before = await state();
    await ipadKeyboard(page, 489);
    await frames(page);
    expect(await state()).toEqual(before);

    // 가려지면 표를 줄여 옮기고, 내리면 돌아온다
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.evaluate(() => window.visualViewport!.dispatchEvent(new Event("resize")));
    await expect.poll(async () => (await state()).maxHeight).toBe("240px");
    await page.evaluate(() => {
      delete (window.visualViewport as unknown as { height?: number }).height;
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(async () => (await state()).maxHeight).toBe("70dvh");
  });
}

/** 0~5의 숫자 열(별점)이 있는 포트폴리오에 책 제목을 쓴 두 행. */
async function stars(page: Page) {
  const seed = await seedSheetCourse();
  await editSchema(seed.portfolioId, (schema) => {
    schema.columns.push({ key: "stars", label: "별점", type: "number", min: 0, max: 5 });
  });
  await open(page, seed, "portfolio");
  for (let row = 1; row <= 2; row++) {
    await page.getByRole("button", { name: "행 추가" }).click();
    await cell(page, row, "책 제목").fill(`책 ${row}`);
  }
  await expect(heading(page)).toHaveText("2행"); // 쓰기 칸은 마지막에 더한 행
  return seed;
}
const addRow = (page: Page) => page.getByRole("button", { name: "행 추가" });
const reverted = (page: Page) => page.getByRole("alert").filter({ hasText: "이전 값으로 되돌렸습니다." });
const rows = (page: Page) => page.getByRole("table").locator("tbody tr");

test("쓰기 칸에 범위를 넘겨 쓰고 「행 추가」를 누르면 행을 늘리지 않고 되돌린 것을 보이며, 다시 누르면 추가한다", async ({ page }) => {
  await stars(page);
  await written(page, 2, "별점").fill("99");
  await addRow(page).click();
  await expect(pane(page).getByRole("alert").filter({ hasText: "이전 값으로 되돌렸습니다." })).toContainText("5 이하");
  await expect(heading(page)).toHaveText("2행");
  await expect(rows(page)).toHaveCount(2);
  await addRow(page).click();
  await expect(heading(page)).toHaveText("3행");
  await expect(rows(page)).toHaveCount(3);
});

test("단추를 눌러도 초점이 남는 브라우저(iPad Safari)에서도 「행 추가」는 한 번 머문다", async ({ page }) => {
  await stars(page);
  await written(page, 2, "별점").fill("99");
  await addRow(page).dispatchEvent("click");
  await expect(reverted(page)).toBeVisible();
  await expect(rows(page)).toHaveCount(2);
  await addRow(page).dispatchEvent("click");
  await expect(rows(page)).toHaveCount(3);
});

// 표의 칸은 행을 늘려도 남아 안내가 그대로 보인다
for (const keeps of [false, true]) {
  test(`쓰기 칸이 열린 채 표의 숫자 칸에 범위를 넘겨 쓰고 「행 추가」를 눌러도 안내가 보인다${keeps ? "(초점이 남는 브라우저)" : ""}`, async ({ page }) => {
    await stars(page);
    await cell(page, 1, "별점").fill("99");
    await (keeps ? addRow(page).dispatchEvent("click") : addRow(page).click());
    await expect(rows(page)).toHaveCount(3);
    await expect(page.getByRole("table").getByRole("alert")).toContainText("5 이하");
    await expect(page.getByRole("table").getByRole("alert")).toBeInViewport();
  });
}

test("키보드 없이 페이지를 끝까지 민 뒤 표 칸에 써도 칸이 표 머리글에 덮이지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await setTemplate(seed.assessmentId, { rowCount: 20 });
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 600 }); // 끝까지 밀면 표 윗변이 화면 밖인 높이
  await open(page, seed);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const target = cell(page, 5, "이름");
  expect(await target.evaluate((el) => el.closest("table")!.parentElement!.getBoundingClientRect().top)).toBeLessThan(0); // 표 상자의 윗변이 화면 위로 나가 있다
  await target.evaluate((el: HTMLElement) => el.focus({ preventScroll: true }));
  await target.pressSequentially("가");
  const head = (await page.getByRole("table").locator("thead th").first().boundingBox())!;
  expect((await target.boundingBox())!.y).toBeGreaterThanOrEqual(head.y + head.height - 1);
});
