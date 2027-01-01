import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { editSchema, expectSaved, loginStudent, openGrid, readEntry, seedSheetCourse, setTemplate, type SheetSeed } from "./support/sheets";

// 이슈 340, ADR 0040 7절: 1024px 이상에서 표 오른쪽의 쓰기 칸. 펼친 상태의 저장·오프라인·제출·템플릿 바뀜을 잰다. iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.

test.describe.configure({ timeout: 120_000 });

const pane = (page: Page) => page.getByRole("region", { name: "쓰기 칸", exact: true });
const cell = (page: Page, row: number, label: string) => page.getByLabel(`${row}번째 행 ${label}`, { exact: true });
const written = (page: Page, row: number, label: string) => page.getByLabel(`쓰기 칸 ${row}행 ${label}`, { exact: true });
const longCell = (page: Page, row: number) => page.getByRole("button", { name: `${row}번째 행 소감 (긴 글 편집창 열기)` });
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
  await expect(pane(page).getByRole("button", { name: "앞 행" })).toBeDisabled();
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
  await page.getByRole("button", { name: "1번째 행 삭제" }).click();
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
async function manyColumns(page: Page) {
  const seed = await seedSheetCourse();
  await editSchema(seed.assessmentId, (schema) => {
    for (let n = 1; n <= 5; n++) schema.columns.push({ key: `long${n}`, label: `서술 ${n}`, type: "long_text" });
  });
  await open(page, seed);
  return seed;
}

const within = async (page: Page, label: string, visibleBottom: number) => {
  const field = (await written(page, 1, label).boundingBox())!;
  const name = (await pane(page).getByText(label, { exact: true }).boundingBox())!;
  const lines = await written(page, 1, label).evaluate((el) => (el.clientHeight - parseFloat(getComputedStyle(el).paddingTop) * 2) / parseFloat(getComputedStyle(el).lineHeight));
  return { top: name.y - 48, bottom: visibleBottom - (field.y + field.height), lines };
};

test("칸이 많은 행은 쓰기 칸 안에서 스크롤하고 앞 행·다음 행은 늘 보인다. 하단 안내가 가리지 않는다", async ({ page }) => {
  const seed = await manyColumns(page);
  const next = pane(page).getByRole("button", { name: "다음 행" });
  await expect(next).toBeInViewport({ ratio: 1 });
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
    await next.click({ trial: true });
  }
});

test("키보드가 올라와 보이는 높이가 줄면 쓰는 칸의 이름과 글 상자 세 줄 이상이 보인다", async ({ page }) => {
  await manyColumns(page);
  for (const label of ["소감", "서술 5"]) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await written(page, 1, label).focus();
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport!, "height", { configurable: true, get: () => 380 });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(async () => (await within(page, label, 380)).bottom, { message: label }).toBeGreaterThanOrEqual(0);
    const box = await within(page, label, 380);
    expect(box.top, label).toBeGreaterThanOrEqual(0);
    expect(box.lines, label).toBeGreaterThanOrEqual(3);
    await page.evaluate(() => {
      delete (window.visualViewport as unknown as { height?: number }).height;
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await written(page, 1, label).blur();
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
