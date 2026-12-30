import { expect, test, type Locator, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { expectSaved, loginStudent, openGrid, readEntry, seedProblems, seedSheetCourse, type SheetSeed } from "./support/sheets";

// 이슈 306: 학생 표에서 방향키로 칸을 옮긴다(외장 키보드·크롬북). iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.

test.describe.configure({ timeout: 120_000 });

const cell = (page: Page, row: number, label: string) => page.getByLabel(`${row}번째 행 ${label}`, { exact: true });
const longCell = (page: Page, row: number) => page.getByRole("button", { name: `${row}번째 행 소감 (긴 글 편집창 열기)` });
const photoCell = (page: Page, row: number) => page.getByRole("button", { name: new RegExp(`^${row}번째 행 사진 `) });

const caret = (input: Locator) => input.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]);
const setCaret = (input: Locator, at: number) => input.evaluate((el: HTMLInputElement, at) => el.setSelectionRange(at, at), at);

async function open(page: Page, seed: SheetSeed, mode: "assessment" | "portfolio" = "assessment") {
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, mode, mode === "assessment" ? seed.assessmentId : seed.portfolioId);
}

/** 수행평가 템플릿의 문서를 DB에서 고친다(화면을 열기 전에). */
async function editSchema(templateId: string, edit: (schema: { rowCount: number; columns: Record<string, unknown>[] }) => void) {
  const db = createTestDb();
  try {
    const row = await db.sheetTemplate.findUniqueOrThrow({ where: { id: templateId } });
    const schema = row.schemaJson as unknown as { rowCount: number; columns: Record<string, unknown>[] };
    edit(schema);
    await db.sheetTemplate.update({ where: { id: templateId }, data: { schemaJson: schema as object } });
  } finally {
    await db.$disconnect();
  }
}

test("한 줄 칸: ↑↓는 같은 열, ←는 맨 앞·→는 맨 끝에서만 옆 칸. 옮기면 저장되고 Tab 순서는 그대로다", async ({ page, browserName }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  const name1 = cell(page, 1, "이름");
  const name2 = cell(page, 2, "이름");

  await name1.fill("가나다");
  await name1.press("ArrowLeft"); // 글 안에서는 커서만 움직인다
  await expect(name1).toBeFocused();
  expect(await caret(name1)).toEqual([2, 2]);
  await name1.press("ArrowRight");
  await expect(name1).toBeFocused();
  await name1.press("ArrowRight"); // 맨 끝에서 옆 칸(긴 글 칸은 단추다)
  await expect(longCell(page, 1)).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(name1).toBeFocused();
  expect(await caret(name1)).toEqual([3, 3]); // 오른쪽에서 왔으면 글 끝에서 이어진다

  await name1.press("ArrowDown");
  await expect(name2).toBeFocused();
  await expectSaved(page);
  expect(JSON.stringify((await readEntry(seed.assessmentId, seed.students[0].id))?.dataJson)).toContain("가나다");

  await name2.fill("라마");
  await name2.press("ArrowUp");
  await expect(name1).toBeFocused();
  expect(await caret(name1)).toEqual([3, 3]);

  await setCaret(name1, 0);
  await name1.press("ArrowLeft"); // 첫 열 왼쪽(번호 칸)으로는 가지 않는다
  await expect(name1).toBeFocused();
  await name1.press("ArrowUp"); // 첫 행 위로도 가지 않는다
  await expect(name1).toBeFocused();
  await expect(name1).toHaveValue("가나다");
  await expect(name2).toHaveValue("라마");

  await name1.press("Tab"); // 맥의 WebKit의 Tab은 단추를 건너뛴다
  await expect(browserName === "webkit" && process.platform === "darwin" ? cell(page, 1, "점수") : longCell(page, 1)).toBeFocused();
});

test("단추·체크 칸에서 ←→로 옮기면 글 칸은 들어간 쪽 끝에서 시작한다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await cell(page, 1, "이름").fill("가나다");
  await cell(page, 1, "점수").fill("85");

  await longCell(page, 1).focus();
  await page.keyboard.press("ArrowRight");
  const score = cell(page, 1, "점수");
  await expect(score).toBeFocused();
  expect(await caret(score)).toEqual([0, 0]);
  await score.press("ArrowLeft");
  await expect(longCell(page, 1)).toBeFocused();

  await cell(page, 1, "확인").focus();
  await page.keyboard.press("ArrowRight");
  await expect(photoCell(page, 1)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(photoCell(page, 2)).toBeFocused();
});

test("글 고르기(Shift), Ctrl·Alt·Cmd, 한글 조합 중에는 옮기지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  const name1 = cell(page, 1, "이름");
  await name1.fill("가나다");

  for (const key of ["Shift+ArrowDown", "Shift+ArrowRight", "Control+ArrowDown", "Alt+ArrowDown", "Meta+ArrowDown"]) {
    await setCaret(name1, 3);
    await name1.press(key);
    await expect(name1, key).toBeFocused();
  }
  await setCaret(name1, 3);
  await name1.press("Shift+ArrowLeft"); // 글 고르기는 그대로다
  expect(await caret(name1)).toEqual([2, 3]);
  await name1.press("ArrowRight"); // 고른 글이 있으면 먼저 고르기가 풀린다
  await expect(name1).toBeFocused();

  // 조합 중의 키는 isComposing으로, 사파리의 조합 확정 키는 keyCode 229로 온다
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"]) {
      await name1.dispatchEvent("keydown", { key, ...init });
      await expect(name1, `${key} ${JSON.stringify(init)}`).toBeFocused();
    }
  }
  await name1.dispatchEvent("keydown", { key: "ArrowDown" }); // 같은 방법의 조합 아닌 키는 옮긴다(위 단언이 헛돌지 않는지)
  await expect(cell(page, 2, "이름")).toBeFocused();
  await expect(name1).toHaveValue("가나다");
});

test("숫자·날짜 칸은 방향키가 값을 바꾸지 않고, 눌러서 들어간 고르는 칸과 긴 글 창은 원래대로다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await open(page, seed);
  await cell(page, 1, "점수").fill("50");
  await cell(page, 1, "점수").press("ArrowDown");
  await expect(cell(page, 2, "점수")).toBeFocused();
  await cell(page, 2, "점수").press("ArrowUp");
  await expect(cell(page, 1, "점수")).toBeFocused();
  await expect(cell(page, 1, "점수")).toHaveValue("50");

  const day1 = cell(page, 1, "날짜");
  const day2 = cell(page, 2, "날짜");
  await day1.fill("2026-03-05");
  await day1.focus();
  await page.keyboard.press("ArrowDown");
  await expect(day2).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(day1).toBeFocused();
  await page.keyboard.press("ArrowUp"); // 첫 행에서도 값이 올라가지 않는다
  await page.keyboard.press("Shift+ArrowUp");
  await page.keyboard.press("ArrowRight"); // 연·월·일 사이의 이동은 브라우저에 맡긴다
  await page.keyboard.press("ArrowLeft");
  await expect(day1).toBeFocused();
  await expect(day1).toHaveValue("2026-03-05");
  await expect(day2).toHaveValue("");

  const grade = cell(page, 1, "등급");
  await grade.focus();
  for (const key of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"]) {
    await grade.press(key);
    await expect(grade, key).toBeFocused();
    await page.keyboard.press("Escape");
  }

  await longCell(page, 1).click();
  const area = page.getByRole("dialog").getByRole("textbox");
  await area.fill("첫 줄\n둘째 줄");
  for (const key of ["ArrowUp", "ArrowUp", "ArrowLeft", "ArrowDown", "ArrowDown", "ArrowRight"]) {
    await area.press(key);
    await expect(area, key).toBeFocused();
  }
  await expect(area).toHaveValue("첫 줄\n둘째 줄");
});

test("조작할 것이 없는 지정 문항 칸은 건너뛰고, 가변 행에서 ↓가 새 행을 만들지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const { hiddenId } = await seedProblems(seed.courseId);
  await editSchema(seed.assessmentId, (schema) => {
    schema.columns = schema.columns.map((c) => (c.key === "ref" ? { ...c, presets: { r1: hiddenId } } : c));
    schema.columns.push({ key: "tail", label: "끝", type: "text" });
  });
  await open(page, seed);
  await photoCell(page, 1).focus();
  await page.keyboard.press("ArrowRight");
  await expect(cell(page, 1, "끝")).toBeFocused();
  await cell(page, 1, "끝").press("ArrowLeft");
  await expect(photoCell(page, 1)).toBeFocused();

  // 같은 열의 위·아래에서도 건너뛴다: 2행의 문항 단추에서 ↑는 갈 곳이 없다
  const pick2 = page.getByRole("button", { name: /^2번째 행 문항 \(문항 고르기 창 열기\)/ });
  await pick2.focus();
  await page.keyboard.press("ArrowUp");
  await expect(pick2).toBeFocused();

  await openGrid(page, seed.courseId, "portfolio", seed.portfolioId);
  await page.getByRole("button", { name: "행 추가" }).click();
  const book = cell(page, 1, "책 제목");
  await book.focus();
  await page.keyboard.press("ArrowDown");
  await expect(book).toBeFocused();
  await expect(page.getByRole("table", { name: "표" }).locator("tbody tr")).toHaveCount(1);
});

test("옮긴 칸은 고정 머리글과 번호 칸 밑에 가리지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await editSchema(seed.assessmentId, (schema) => {
    schema.rowCount = 30;
  });
  await open(page, seed);
  const scroller = page.getByTestId("sheet-scroll");
  const header = scroller.locator("thead th").first();

  /** 칸(td)이 머리글 아래, 번호 열 오른쪽, 표 안에 온전히 보인다. */
  async function expectUncovered(target: Locator) {
    await expect(target).toBeFocused();
    const td = (await target.locator("xpath=ancestor::td").boundingBox())!;
    const head = (await header.boundingBox())!;
    const box = (await scroller.boundingBox())!;
    expect(td.y).toBeGreaterThanOrEqual(head.y + head.height - 1);
    expect(td.x).toBeGreaterThanOrEqual(head.x + head.width - 1);
    expect(td.y + td.height).toBeLessThanOrEqual(box.y + box.height + 1);
    expect(td.x + td.width).toBeLessThanOrEqual(box.x + box.width + 1);
  }

  // 위로: 9행이 머리글 밑에 반쯤 걸친 상태에서 10행 → 9행
  const name10 = cell(page, 10, "이름");
  await name10.evaluate((el) => {
    const scroll = el.closest<HTMLElement>('[data-testid="sheet-scroll"]')!;
    const td = el.closest("td")!;
    scroll.scrollTop += td.getBoundingClientRect().top - scroll.querySelector("thead th")!.getBoundingClientRect().bottom - 8;
    el.focus({ preventScroll: true });
  });
  await page.keyboard.press("ArrowUp");
  await expectUncovered(cell(page, 9, "이름"));

  // 아래로 끝까지: 표 아래에 가려지지 않는다
  for (let row = 10; row <= 16; row++) {
    await page.keyboard.press("ArrowDown");
    await expectUncovered(cell(page, row, "이름"));
  }

  // 왼쪽: 이름 열이 번호 칸 밑에 들어간 상태에서 소감 → 이름
  await longCell(page, 16).evaluate((el) => {
    el.closest<HTMLElement>('[data-testid="sheet-scroll"]')!.scrollLeft = 120;
    el.focus({ preventScroll: true });
  });
  await page.keyboard.press("ArrowLeft");
  await expectUncovered(cell(page, 16, "이름"));
});

test("창이 낮아 페이지까지 내려가 있어도 옮긴 칸은 앱 상단 막대 밑에 가리지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await editSchema(seed.assessmentId, (schema) => {
    schema.rowCount = 30;
  });
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 650 });
  await open(page, seed);
  const bar = page.locator("header.sticky");
  const scroller = page.getByTestId("sheet-scroll");
  const header = scroller.locator("thead th").first(); // 페이지를 내려도 붙어 있는 것은 thead가 아니라 th다

  // 표 맨 위에 20행이 오게 하고 페이지를 끝까지 내린다
  await cell(page, 20, "이름").evaluate((el) => {
    el.focus({ preventScroll: true });
    const scroll = el.closest<HTMLElement>('[data-testid="sheet-scroll"]')!;
    scroll.scrollTop += el.closest("td")!.getBoundingClientRect().top - scroll.querySelector("thead th")!.getBoundingClientRect().bottom;
    window.scrollTo(0, document.documentElement.scrollHeight);
  });
  const barBottom = async () => {
    const box = (await bar.boundingBox())!;
    return box.y + box.height;
  };
  expect((await scroller.boundingBox())!.y).toBeLessThan(await barBottom()); // 표 위쪽이 막대 뒤에 있다
  for (let row = 19; row >= 15; row--) {
    await page.keyboard.press("ArrowUp");
    await expect(cell(page, row, "이름")).toBeFocused();
    const td = (await cell(page, row, "이름").locator("xpath=ancestor::td").boundingBox())!;
    const head = (await header.boundingBox())!;
    expect(td.y, `${row}행(막대)`).toBeGreaterThanOrEqual((await barBottom()) - 1);
    expect(td.y, `${row}행(머리글)`).toBeGreaterThanOrEqual(head.y + head.height - 1);
  }
});

/** 등급 옆에 고르는 칸을 하나 더 두고 4행으로 늘린 표. */
async function openWithSelects(page: Page) {
  const seed = await seedSheetCourse();
  await editSchema(seed.assessmentId, (schema) => {
    schema.rowCount = 4;
    const at = schema.columns.findIndex((c) => c.key === "grade") + 1;
    schema.columns.splice(at, 0, { key: "tier", label: "단계", type: "select", options: ["가", "나", "다"] });
  });
  await open(page, seed);
  return seed;
}

/** 합성 keydown을 보내고 화면이 기본 동작을 막았는지 돌려준다(실제 키는 브라우저마다 목록을 띄우는 방식이 달라, 막는지로 본다). */
const prevented = (target: Locator, key: string, init: { altKey?: boolean } = {}) =>
  target.evaluate((el, event) => !el.dispatchEvent(new KeyboardEvent("keydown", event)), { key, bubbles: true, cancelable: true, ...init });

test("방향키로 들어온 고르는 칸은 네 방향이 칸 옮기기라 값과 저장이 그대로다(꾹 눌러도)", async ({ page }) => {
  const seed = await openWithSelects(page);
  const grade = (row: number) => cell(page, row, "등급");
  const tier = (row: number) => cell(page, row, "단계");
  for (let row = 1; row <= 4; row++) await grade(row).selectOption("중");
  await tier(1).selectOption("나");
  await expectSaved(page);
  const stored = async () => JSON.stringify((await readEntry(seed.assessmentId, seed.students[0].id))?.dataJson);
  const before = await stored();
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && request.url().includes("/api/")) writes.push(`${request.method()} ${request.url()}`);
  });

  await cell(page, 1, "확인").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(tier(1)).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(grade(1)).toBeFocused();
  for (let row = 2; row <= 4; row++) {
    await page.keyboard.press("ArrowDown");
    await expect(grade(row)).toBeFocused();
  }
  await page.keyboard.press("ArrowDown"); // 끝 행에서도 값이 바뀌지 않는다
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowUp");
  await expect(grade(4)).toBeFocused();
  for (let row = 3; row >= 1; row--) {
    await page.keyboard.press("ArrowUp");
    await expect(grade(row)).toBeFocused();
  }
  await page.keyboard.press("ArrowUp");
  await expect(grade(1)).toBeFocused();

  // 꾹 누른 키: 떼지 않고 다시 누르면 repeat이다
  for (let i = 0; i < 4; i++) await page.keyboard.down("ArrowDown");
  await page.keyboard.up("ArrowDown");
  await expect(grade(4)).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(tier(4)).toBeFocused();

  for (let row = 1; row <= 4; row++) await expect(grade(row)).toHaveValue("중");
  await expect(tier(1)).toHaveValue("나");
  await expect(tier(4)).toHaveValue("");
  await page.waitForTimeout(3000); // 자동 저장 디바운스(2초)를 지난다
  expect(writes).toEqual([]);
  expect(await stored()).toBe(before);
});

/** 브라우저가 이 칸의 목록이 열려 있다고 하는가. */
const listOpen = (target: Locator) => target.evaluate((el) => el.matches(":open"));

/** 플랫폼에 따라 갈리는 시험이 어느 갈래를 탔는지 남긴다. 목록 리포터는 annotations를 보이지 않아 CI 로그에도 적는다. */
function note(description: string) {
  test.info().annotations.push({ type: "갈래", description });
  console.log(`[갈래] ${test.info().project.name}: ${description}`);
}

/** 방향키로만 1행 등급 칸에 들어간다. */
async function enterGradeByArrow(page: Page) {
  await cell(page, 1, "확인").focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(cell(page, 1, "등급")).toBeFocused();
}

/** 원래 동작: 화면이 네 방향 어느 것도 막지 않는다. */
async function expectOriginal(target: Locator, how: string) {
  for (const arrow of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"]) expect(await prevented(target, arrow), `${how} 뒤 ${arrow}`).toBe(false);
  await expect(target).toBeFocused();
}

// 목록을 띄우는 키와 떠 있는 목록이 키를 가져가는지는 브라우저·운영체제마다 다르다. 그에 따른 단언은 브라우저가 열렸다·닫혔다고 할 때만 본다.
test("고르는 칸은 Space·Alt+↓나 누르기로 열면 원래 동작이고, 고르거나 Escape 뒤에는 다시 칸 옮기기다", async ({ page }) => {
  await openWithSelects(page);
  const grade = cell(page, 1, "등급");
  const tier = cell(page, 1, "단계");
  const below = cell(page, 2, "등급");
  const enterByArrow = () => enterGradeByArrow(page);

  for (const key of [" ", "Alt+ArrowDown"]) {
    await enterByArrow();
    await page.keyboard.press(key);
    const opened = await listOpen(grade);
    note(`${key === " " ? "Space" : key}: 목록 ${opened ? "열림, 원래 동작 확인" : "안 열림, 건너뜀"}`);
    if (opened) await expectOriginal(grade, key);
  }

  // 고른 뒤: 떠 있는 목록이 키를 가져가면 실제 키로 골라지고, 아니면 selectOption으로 고른다
  await enterByArrow();
  await page.keyboard.press(" ");
  if (await listOpen(grade)) {
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
  }
  const picked = (await grade.inputValue()) === "상";
  note(`고르기: ${picked ? "실제 키" : "selectOption"}`);
  if (!picked) await grade.selectOption("상");
  await expect(grade).toHaveValue("상");
  // 진단(임시): CI의 WebKit에서 고른 뒤 ↓가 어디로 가는지 본다
  const state = () =>
    grade.evaluate((el: HTMLSelectElement) => {
      const active = document.activeElement;
      return `active=${active?.tagName}:${active?.getAttribute("aria-label")} arrow=${el.dataset.arrow} open=${el.matches(":open")} disabled=${el.disabled} value=${el.value}`;
    });
  await page.evaluate(() => {
    for (const type of ["keydown", "keyup", "change", "focusin", "focusout", "pointerdown"])
      window.addEventListener(type, (event) => {
        const el = event.target as HTMLElement;
        console.log(`${type} ${(event as KeyboardEvent).key ?? ""} ${el.getAttribute?.("aria-label") ?? el.tagName} arrow=${el.dataset?.arrow} prevented=${event.defaultPrevented}`);
      });
  });
  page.on("console", (message) => note(`진단 콘솔: ${message.text()}`));
  note(`진단 누르기 전: ${await state()}`);
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(1000);
  note(`진단 누른 뒤: ${await state()}`);
  await expect(below).toBeFocused();
  await expect(grade).toHaveValue("상");
  await expectSaved(page);

  // Escape로 닫은 뒤에도 칸 옮기기다
  await enterByArrow();
  await page.keyboard.press(" ");
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowDown");
  await expect(below).toBeFocused();
  await expect(grade).toHaveValue("상");

  // 같은 값을 다시 고른 뒤(change가 없다): 목록이 Enter를 가져가 닫히는 브라우저에서만 볼 수 있다
  await enterByArrow();
  await page.keyboard.press(" ");
  let repicked = false;
  if (await listOpen(grade)) {
    await page.keyboard.press("Enter");
    repicked = !(await listOpen(grade));
    if (repicked) {
      await page.keyboard.press("ArrowDown");
      await expect(below).toBeFocused();
      await expect(grade).toHaveValue("상");
    }
  }
  note(`같은 값 다시 고르기: ${repicked ? "확인" : "건너뜀"}`);
  await page.keyboard.press("Escape");

  // 마우스·터치로 누르면 그때부터 원래 동작이다
  await tier.focus();
  await enterByArrow();
  await grade.click();
  await expectOriginal(grade, "누르기");
  await page.keyboard.press("Escape");

  // Tab으로 들어온 칸은 처음부터 원래 동작이다. 방향키로 들어왔던 칸도 떠났다가 Tab으로 오면 그렇다
  await tier.focus();
  await enterByArrow();
  await page.keyboard.press("Tab");
  await expect(tier).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(grade).toBeFocused();
  await expectOriginal(grade, "Tab");
});

test("`:open`의 답이 정상·모름·늘 참·늘 거짓이어도, 열렸다고 한 적이 있을 때만 닫힘을 믿는다", async ({ page }) => {
  await openWithSelects(page);
  const grade = cell(page, 1, "등급");
  /** 이 칸의 `:open` 답을 바꾼다. 합성 키만 보내므로 실제 목록은 뜨지 않는다. */
  const answer = (value: boolean | "unknown") =>
    grade.evaluate((el, value) => {
      el.matches = ((selector: string) => {
        if (selector !== ":open") return Element.prototype.matches.call(el, selector);
        if (value === "unknown") throw new DOMException("unknown", "SyntaxError");
        return value;
      }) as typeof el.matches;
    }, value);
  const twoFrames = () => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const pressOpen = async (value: boolean | "unknown") => {
    await enterGradeByArrow(page);
    await answer(value);
    expect(await prevented(grade, " ")).toBe(false);
    await twoFrames();
  };

  // 정상: 열려 있는 동안은 원래 동작, 닫혔다고 하면 칸 옮기기
  await pressOpen(true);
  await expectOriginal(grade, "열림");
  await answer(false);
  expect(await prevented(grade, "ArrowDown")).toBe(true);
  await expect(cell(page, 2, "등급")).toBeFocused();

  // Enter는 닫힌 칸을 열지 않는 브라우저가 있어, 다음 프레임에 열렸다고 할 때만 원래 동작이다
  const enterThenDown = async (value: boolean | "unknown") => {
    await enterGradeByArrow(page);
    await answer(value);
    expect(await prevented(grade, "Enter")).toBe(false);
    await twoFrames();
  };
  await enterThenDown(true);
  await expectOriginal(grade, "Enter로 열림");
  for (const value of [false, "unknown"] as const) {
    await enterThenDown(value);
    await page.keyboard.press("ArrowDown");
    await expect(cell(page, 2, "등급"), `Enter, ${value}`).toBeFocused();
    await expect(grade).toHaveValue("");
  }
  // 다음 프레임 전에 온 ↓도 값을 바꾸지 않는다
  await enterGradeByArrow(page);
  await answer(true);
  const early = await grade.evaluate((el) => {
    const press = (key: string) => !el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    press("Enter");
    return press("ArrowDown");
  });
  expect(early).toBe(true);
  await expect(cell(page, 2, "등급")).toBeFocused();

  // 늘 참, 모름, 늘 거짓: 원래 동작으로 남아 키로 고를 수 있다
  for (const value of [true, "unknown", false] as const) {
    await pressOpen(value);
    await expectOriginal(grade, String(value));
    // 연 뒤의 Enter는 고르기라 상태를 바꾸지 않는다
    expect(await prevented(grade, "Enter")).toBe(false);
    await twoFrames();
    await expectOriginal(grade, `${value}, Enter`);
  }
});
