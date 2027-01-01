import { expect, test, type Locator, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, mainNav } from "./support/admin";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { hydrated } from "./support/sheets";

// 이슈 341(ADR 0040 8절): 교사 채점 두 칸 — 왼쪽 학생 목록, 아래에 붙는 총점·저장 줄, 「저장하고 다음」, 나가기 전 확인.
// iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
test.describe.configure({ timeout: 180_000 });

const TITLE = "과학 탐구 보고서";

const schema = (mode: "assessment" | "portfolio", rowCount: number, longColumn: boolean, growable: boolean) => ({
  version: 1,
  mode,
  layout: "rows",
  ...(growable ? { rowMode: "growable" } : { rowMode: "fixed", rowCount }),
  columns: [
    { key: "memo", label: "소감", type: "text", required: true },
    ...(longColumn ? [{ key: "essay", label: "느낀 점", type: "long_text" }] : []),
    { key: "opinion", label: "교사 의견", type: "text", teacherOnly: true },
    { key: "pt", label: "항목 점수", type: "number", teacherOnly: true, min: 0, max: 10 },
  ],
});

type SeedOptions = { count?: number; unwritten?: number[]; mode?: "assessment" | "portfolio"; readOnlyYear?: boolean; rowCount?: number; longColumn?: boolean; growable?: boolean };

async function seed({ count = 4, unwritten = [2], mode = "assessment", readOnlyYear = false, rowCount = 2, longColumn = false, growable = false }: SeedOptions = {}) {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, readOnlyYear ? await ensureSchoolYear(2081, true) : await ensureSchoolYear(2087));
  const db = createTestDb();
  try {
    const template = await db.sheetTemplate.create({ data: { courseId: course.id, title: TITLE, mode, schemaJson: schema(mode, rowCount, longColumn, growable), published: true } });
    const entries = new Map<number, string>();
    for (let number = 1; number <= count; number++) {
      const student = await db.student.create({ data: { courseId: course.id, number, name: `가상${number}`, codeHash: crypto.randomUUID(), codeIssuedAt: new Date() } });
      if (unwritten.includes(number)) continue;
      const now = new Date();
      const entry = await db.sheetEntry.create({
        data: {
          templateId: template.id,
          studentId: student.id,
          status: mode === "assessment" ? "submitted" : "draft",
          dataJson: { rows: Array.from({ length: rowCount }, (_, i) => ({ id: `r${i + 1}`, cells: { memo: `${number}번의 ${i + 1}째 소감`, ...(longColumn ? { essay: `${i + 1}째 긴 글` } : {}) } })) },
          lastSavedAt: now,
          submittedAt: mode === "assessment" ? now : null,
        },
      });
      entries.set(number, entry.id);
    }
    const base = `/admin/courses/${course.id}/templates/${template.id}/entries`;
    return { teacher, course, templateId: template.id, base, entries, url: (n: number) => `${base}/${entries.get(n)}` };
  } finally {
    await db.$disconnect();
  }
}
type Seed = Awaited<ReturnType<typeof seed>>;

async function stored(s: Seed, number: number) {
  const db = createTestDb();
  try {
    const row = await db.sheetEntry.findUniqueOrThrow({ where: { id: s.entries.get(number)! }, select: { score: true, status: true, version: true } });
    return { score: row.score?.toNumber() ?? null, status: row.status, version: row.version };
  } finally {
    await db.$disconnect();
  }
}

async function open(page: Page, s: Seed, number: number) {
  await loginAsTeacher(page, s.teacher);
  await page.goto(s.url(number));
  await hydrated(page);
}

const list = (page: Page) => page.getByRole("navigation", { name: "학생 목록" });
const row = (page: Page, number: number) => list(page).getByTestId("grade-student").filter({ hasText: new RegExp(`^${number}번 `) });
const title = (page: Page) => page.getByTestId("entry-title");
const score = (page: Page) => page.getByLabel("총점", { exact: true });
const opinion = (page: Page) => page.getByLabel("1번째 행 교사 의견", { exact: true });
const saveNext = (page: Page) => page.getByRole("button", { name: "저장하고 다음" });
const saveOnly = (page: Page) => page.getByRole("button", { name: "저장", exact: true });
const isAt = async (page: Page, number: number) => {
  await expect(title(page)).toContainText(`${number}번 가상${number}`);
  await hydrated(page);
};
const entryPatches = (page: Page) => {
  const sent: string[] = [];
  page.on("request", (r) => r.method() === "PATCH" && sent.push(r.url()));
  return sent;
};

test("왼쪽 목록에 번호·이름·상태·총점이 있고, 쓰지 않은 학생은 누를 수 없으며, 1023px 이하는 한 칸이다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  await expect(page.locator("h1")).toHaveCount(1);
  await expect(list(page).getByTestId("grade-student")).toHaveCount(4);
  await expect(row(page, 1)).toContainText("가상1");
  await expect(row(page, 1)).toContainText("제출");
  await expect(row(page, 1)).toHaveAttribute("aria-current", "page");
  await expect(row(page, 3)).toHaveRole("link");
  const blank = row(page, 2);
  await expect(blank).toContainText("미작성");
  await expect(blank).toHaveAttribute("aria-disabled", "true"); // 낭독기: 누를 수 없는 링크
  await expect(blank).not.toHaveAttribute("href", /.*/);
  expect((await row(page, 3).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await blank.click({ force: true });
  await expect(title(page)).toContainText("1번");

  const listBox = (await list(page).boundingBox())!;
  const table = (await page.getByTestId("teacher-scroll").boundingBox())!;
  expect(listBox.width).toBeLessThanOrEqual(320);
  expect(table.x).toBeGreaterThanOrEqual(listBox.x + listBox.width);
  await expect(page.getByRole("link", { name: "전체 표" })).toHaveAttribute("href", s.base);
  await expect(page.getByTestId("entry-position")).toHaveText("1 / 3");

  for (const width of [1023, 768]) {
    await page.setViewportSize({ width, height: 768 });
    await expect(list(page)).toBeHidden();
    await expect(saveNext(page)).toBeVisible();
    await expect(page.getByRole("link", { name: "전체 표" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

test("「저장하고 다음」은 저장한 뒤 누를 수 있는 다음 학생으로 가고, 채점 완료로 바꾸지 않으며, 뒤로 와도 목록의 총점이 새 값이다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  await score(page).fill("17.5");
  await opinion(page).fill("잘 썼다");
  await saveNext(page).click();
  await isAt(page, 3); // 2번은 쓰지 않았다
  await expect(row(page, 1)).toContainText("17.5점");
  await expect(score(page)).toHaveValue("");
  expect(await stored(s, 1)).toMatchObject({ score: 17.5, status: "submitted" });
  expect(await stored(s, 3)).toMatchObject({ score: null });

  await page.goBack();
  await isAt(page, 1);
  await expect(score(page)).toHaveValue("17.5");
  await expect(opinion(page)).toHaveValue("잘 썼다");
  await expect(row(page, 1)).toContainText("17.5점");

  // 바뀐 것이 없으면 저장 요청 없이 넘어간다
  const sent = entryPatches(page);
  await saveNext(page).click();
  await isAt(page, 3);
  expect(sent).toEqual([]);

  // 채점 완료도 목록에 바로 보이고, 이전 학생을 거쳐 뒤로 와도 남는다
  await page.getByRole("button", { name: "채점 완료" }).click();
  await expect(row(page, 3)).toContainText("채점 완료");
  await row(page, 4).click();
  await isAt(page, 4);
  await expect(row(page, 3)).toContainText("채점 완료");
  await page.goBack();
  await isAt(page, 3);
  await expect(page.getByTestId("status-label")).toHaveText("채점 완료");
  await expect(row(page, 3)).toContainText("채점 완료");
});

test("전체 표에서 들어와 채점하고 뒤로 가면 전체 표의 총점이 새 값이다", async ({ page }) => {
  const s = await seed();
  await loginAsTeacher(page, s.teacher);
  await page.goto(s.base);
  await hydrated(page);
  await page.getByRole("link", { name: "1번 가상1 기록 열기" }).click();
  await isAt(page, 1);
  await score(page).fill("9");
  await saveOnly(page).click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다");
  await page.goBack();
  await expect(page.getByTestId("entry-row").first()).toContainText("9");
});

test("저장이 실패하면 넘어가지 않고 안내를 보이며 쓴 값이 남는다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  await page.route("**/api/admin/courses/*/entries/*", (route) =>
    route.request().method() === "PATCH" ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "서버 오류입니다." } }) }) : route.continue(),
  );
  await score(page).fill("12");
  await saveNext(page).click();
  await expect(page.getByTestId("panel-message")).toHaveRole("alert");
  await expect(page.getByTestId("panel-message")).toBeInViewport();
  await expect(title(page)).toContainText("1번");
  await expect(score(page)).toHaveValue("12");
  await expect(page.getByText("저장하지 않은 변경이 있습니다.")).toBeVisible();
  await expect(row(page, 1)).not.toContainText("12점");
  await expect(saveNext(page)).toBeEnabled();
});

test("버전이 어긋나면 남아서 새 학생 내용을 보이고, 다시 누르면 넘어간다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  const db = createTestDb();
  try {
    await db.sheetEntry.update({
      where: { id: s.entries.get(1)! },
      data: { version: { increment: 1 }, dataJson: { rows: [{ id: "r1", cells: { memo: "그사이 고친 소감" } }] } },
    });
  } finally {
    await db.$disconnect();
  }
  await score(page).fill("11");
  await saveNext(page).click();
  await expect(page.getByTestId("panel-message")).toContainText("학생이 내용을 바꿨습니다");
  await expect(title(page)).toContainText("1번");
  await expect(page.getByText("그사이 고친 소감")).toBeVisible();
  expect(await stored(s, 1)).toMatchObject({ score: 11 });
  await saveNext(page).click();
  await isAt(page, 3);
});

test("마지막 학생은 「저장」만 보인다", async ({ page }) => {
  const s = await seed({ count: 4, unwritten: [4] });
  await open(page, s, 3); // 뒤의 4번은 쓰지 않았다
  await expect(saveOnly(page)).toBeVisible();
  await expect(saveNext(page)).toHaveCount(0);
  await score(page).fill("3");
  await saveOnly(page).click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다");
  await expect(title(page)).toContainText("3번");
});

test("고칠 칸이 남은 채 「저장하고 다음」을 누르면 한 번 멈춘다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  await page.getByLabel("1번째 행 항목 점수", { exact: true }).fill("99"); // 0~10
  await saveNext(page).click();
  await expect(page.getByTestId("panel-message")).toContainText("고칠 칸");
  await expect(title(page)).toContainText("1번");
  await saveNext(page).click(); // 칸이 이전 값으로 돌아간 것을 보았다
  await isAt(page, 3);
});

test("저장하지 않은 값이 있으면 목록·이전·다음·전체 표·탭·뒤로 가기·창 닫기에서 묻고, 거절하면 값이 남는다", async ({ page }) => {
  const s = await seed();
  await loginAsTeacher(page, s.teacher);
  await page.goto(s.base);
  await hydrated(page);
  await page.getByRole("link", { name: "3번 가상3 기록 열기" }).click();
  await isAt(page, 3);
  await score(page).fill("14");

  const asked: string[] = [];
  let accept = false;
  page.on("dialog", (dialog) => {
    asked.push(dialog.type() === "beforeunload" ? "beforeunload" : dialog.message());
    void (accept ? dialog.accept() : dialog.dismiss());
  });
  const stays = async (leave: () => Promise<unknown>) => {
    const before = asked.length;
    await leave();
    await expect.poll(() => asked.length).toBe(before + 1);
    await expect(page).toHaveURL(new RegExp(`${s.url(3)}$`));
    await expect(score(page)).toHaveValue("14");
  };
  await stays(() => row(page, 4).click());
  await stays(() => page.getByRole("link", { name: "이전 학생" }).click());
  await stays(() => page.getByRole("link", { name: "다음 학생" }).click());
  await stays(() => page.getByRole("link", { name: "전체 표" }).click());
  await stays(() => mainNav(page).getByRole("link", { name: "명단" }).click());
  await stays(() => page.evaluate(() => history.back()));
  await stays(() => page.evaluate(() => history.back())); // 두 번째에도 같다
  expect(asked.every((m) => m.includes("저장하지 않은"))).toBe(true);
  await stays(() => page.close({ runBeforeUnload: true }));
  expect(asked.at(-1)).toBe("beforeunload");

  accept = true;
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(new RegExp(`${s.base}$`));
  await expect(page.getByRole("heading", { name: `${TITLE} 학생 기록` })).toBeVisible();
  expect(await stored(s, 3)).toMatchObject({ score: null });
});

test("저장 중에 두 번 누르거나 다른 학생을 눌러도 값은 그 학생에게만 남고, 고른 학생에 머문다", async ({ page }) => {
  const s = await seed({ count: 5, unwritten: [] });
  await open(page, s, 1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/admin/courses/*/entries/*", async (route) => {
    if (route.request().method() === "PATCH") await gate;
    await route.continue();
  });
  const sent = entryPatches(page);
  await score(page).fill("15");
  await saveNext(page).dblclick();
  await expect(score(page)).toBeDisabled();
  page.once("dialog", (dialog) => void dialog.accept());
  await row(page, 4).click();
  await isAt(page, 4);
  await expect(score(page)).toHaveValue("");
  release();
  await expect.poll(async () => (await stored(s, 1)).score).toBe(15);
  await expect(row(page, 1)).toContainText("15점"); // 옮겨 온 화면의 목록도 새 값이 된다
  await expect(title(page)).toContainText("4번");
  expect(sent).toHaveLength(1);
  expect(await stored(s, 2)).toMatchObject({ score: null });
  expect(await stored(s, 4)).toMatchObject({ score: null });
});

test("학생 28명의 긴 목록은 학생을 옮겨도 내려 본 자리가 그대로다", async ({ page }) => {
  const s = await seed({ count: 28, unwritten: [3, 20] });
  await open(page, s, 1);
  const column = page.locator("[data-list-column]");
  await column.evaluate((el) => (el.scrollTop = 500));
  await row(page, 15).click();
  await isAt(page, 15);
  await expect.poll(() => column.evaluate((el) => el.scrollTop)).toBe(500);
  await saveNext(page).click();
  await isAt(page, 16);
  await expect.poll(() => column.evaluate((el) => el.scrollTop)).toBe(500);
  await expect(row(page, 16)).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("총점·저장 줄은 아래에 붙고 초점을 받은 칸과 마지막 행을 가리지 않으며, 화상 키보드 높이에서는 붙지 않는다", async ({ page }) => {
  const s = await seed({ rowCount: 20 });
  await open(page, s, 1);
  const bar = page.getByTestId("grade-bar");
  const box = async () => (await bar.boundingBox())!;
  await expect(bar).toHaveCSS("position", "sticky");
  expect((await box()).y + (await box()).height).toBeCloseTo(768, 0);

  for (const n of [9, 20]) {
    const cell = page.getByLabel(`${n}번째 행 교사 의견`, { exact: true });
    await cell.focus();
    await expect.poll(async () => { const c = (await cell.boundingBox())!; return c.y + c.height - (await box()).y; }).toBeLessThanOrEqual(0);
    await expect(cell).toBeInViewport({ ratio: 1 });
  }
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const table = (await page.getByTestId("teacher-scroll").boundingBox())!;
  expect(table.y + table.height).toBeLessThanOrEqual((await box()).y);

  await page.setViewportSize({ width: 1024, height: 400 });
  await expect(bar).not.toHaveCSS("position", "sticky");
  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(bar).not.toHaveCSS("position", "sticky");
});

test("브라우저가 글자 줄까지만 밀어 표 상자에 잘린 칸은 마저 밀어 다 보인다", async ({ page }) => {
  const s = await seed({ rowCount: 20 });
  await open(page, s, 1);
  const cell = page.getByLabel("20번째 행 교사 의견", { exact: true });
  await cell.focus();
  await expect(cell).toBeInViewport({ ratio: 1 });
  // CI의 Linux WebKit이 초점을 줄 때 남기는 자리(끝에서 12px 덜 밀림)를 만들고, 브라우저가 밀지 않게 초점만 준다
  await cell.evaluate((el: HTMLInputElement) => {
    el.blur();
    el.closest("table")!.parentElement!.scrollTop -= 12;
    el.focus({ preventScroll: true });
  });
  await expect(cell).toBeInViewport({ ratio: 1 });
});

/** 화상 키보드 흉내: 창(레이아웃)은 그대로 두고 보이는 영역의 높이만 바꾼다. iPadOS처럼 innerHeight도 따로 움직일 수 있다. */
const showKeyboard = (page: Page, visible: number, inner?: number) =>
  page.evaluate(
    ([visible, inner]) => {
      Object.defineProperty(window.visualViewport!, "height", { configurable: true, get: () => visible });
      if (inner) Object.defineProperty(window, "innerHeight", { configurable: true, get: () => inner });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    },
    [visible, inner ?? 0],
  );

test("키보드가 있는 동안 innerHeight가 줄어도 레이아웃 높이와 견줘 아래 줄을 뗀다", async ({ page }) => {
  const s = await seed({ rowCount: 20 });
  await open(page, s, 1);
  const bar = page.getByTestId("grade-bar");
  await expect(bar).toHaveCSS("position", "sticky");
  await showKeyboard(page, 560, 600);
  await expect(bar).not.toHaveCSS("position", "sticky");
});

test("총점에 초점을 둔 채 키보드가 올라오면 총점 칸이 보이는 영역 안에 남는다", async ({ page }) => {
  const s = await seed({ rowCount: 20 });
  await open(page, s, 1);
  await score(page).focus();
  await page.setViewportSize({ width: 1024, height: 400 }); // 창까지 줄여야 페이지를 끝까지 밀 수 있다
  await expect(page.getByTestId("grade-bar")).not.toHaveCSS("position", "sticky");
  await expect(score(page)).toBeInViewport({ ratio: 1 });
});

test("메모 창을 연 사이 학생이 지운 행이 사라지면 「저장하고 다음」이 다시 먹는다", async ({ page }) => {
  const s = await seed({ growable: true });
  await open(page, s, 1);
  await score(page).fill("7"); // 저장한 것이 있어야 뒤로 돌아온 화면이 다시 읽는다
  await saveNext(page).click();
  await isAt(page, 3);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  await page.route(`**${s.url(1)}*`, async (route) => {
    held = true;
    await gate;
    await route.continue();
  });
  await page.goBack();
  await isAt(page, 1);
  await expect.poll(() => held).toBe(true);
  await page.getByRole("button", { name: "2번째 행 소감 메모 달기" }).click();
  await expect(page.getByTestId("note-dialog")).toBeVisible();
  const db = createTestDb();
  try {
    await db.sheetEntry.update({ where: { id: s.entries.get(1)! }, data: { dataJson: { rows: [{ id: "r1", cells: { memo: "남은 행" } }] }, version: { increment: 1 } } });
  } finally {
    await db.$disconnect();
  }
  release();
  await expect(page.getByRole("button", { name: "2번째 행 소감 메모 달기" })).toHaveCount(0);
  await expect(page.getByTestId("note-dialog")).toHaveCount(0);
  await saveNext(page).click();
  await isAt(page, 3);
});

test("포트폴리오도 같은 단추와 규칙이다", async ({ page }) => {
  const s = await seed({ mode: "portfolio" });
  await open(page, s, 1);
  await expect(page.getByRole("button", { name: "채점 완료" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "재작성 허용" })).toBeDisabled();
  await expect(row(page, 1)).toContainText("작성 중");
  await opinion(page).fill("포트폴리오 의견");
  await saveNext(page).click();
  await isAt(page, 3);
});

test("읽기 전용 학년도는 저장 단추가 꺼지고 목록으로 옮겨 다닐 수 있다", async ({ page }) => {
  const s = await seed({ readOnlyYear: true });
  await open(page, s, 1);
  await expect(saveNext(page)).toBeDisabled();
  await expect(saveOnly(page)).toBeDisabled();
  await row(page, 3).click();
  await isAt(page, 3);
});

test("다른 교사와 관리 교사는 채점 화면의 학생 목록을 볼 수 없다", async ({ browser, baseURL, page }) => {
  const s = await seed();
  for (const role of ["teacher", "owner"] as const) {
    const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
    const other = await context.newPage();
    try {
      await loginAsTeacher(other, await createTeacherAccount("active", role));
      await other.goto(s.url(1));
      await expect(other.getByRole("heading").first()).toBeVisible();
      await expect(list(other)).toHaveCount(0);
      await expect(other.getByText("가상1")).toHaveCount(0);
      await expect(title(other)).toHaveCount(0);
    } finally {
      await context.close();
    }
  }
  await page.close();
});

// ---- 리뷰에서 나온 것(PR 348) ----

const scrollY = (page: Page) => page.evaluate(() => window.scrollY);
/** 20행 표: 표 상자의 아래 끝이 붙은 줄 밑으로 들어가 있다 */
async function openTall(page: Page) {
  const s = await seed({ rowCount: 20, longColumn: true });
  await open(page, s, 1);
  const table = (await page.getByTestId("teacher-scroll").boundingBox())!;
  const bar = (await page.getByTestId("grade-bar").boundingBox())!;
  expect(table.y + table.height, "표 상자가 붙은 줄에 가려진다(시험이 비지 않게)").toBeGreaterThan(bar.y);
  return s;
}

test("학생 글을 누르거나 메모 단추를 누르고 있어도 페이지가 밀리지 않고 창이 열린다", async ({ page }) => {
  await openTall(page);
  const press = async (target: Locator) => {
    const box = (await target.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(90);
    await page.mouse.up();
  };
  await press(page.getByText("1번의 1째 소감"));
  await page.waitForTimeout(200);
  expect(await scrollY(page)).toBe(0);

  await press(page.getByRole("button", { name: "2번째 행 소감 메모 달기", exact: true }));
  await expect(page.getByTestId("note-dialog")).toBeVisible();
  expect(await scrollY(page)).toBe(0);
  await page.getByRole("button", { name: "닫기", exact: true }).click();

  // 창을 닫으면 WebKit은 표 상자에 초점을 돌려주며 상자를 보이게 민다(전과 같다). 누름이 더 밀지 않는지만 본다.
  const before = await scrollY(page);
  await press(page.getByRole("button", { name: "2번째 행 느낀 점 (긴 글 읽기)", exact: true }));
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await scrollY(page)).toBe(before);
});

test.describe("손가락", () => {
  test.use({ hasTouch: true });
  test("화면을 톡 눌러도 페이지가 그대로이고 창이 열린다", async ({ page }) => {
    await openTall(page);
    await page.getByText("1번의 1째 소감").tap();
    await page.waitForTimeout(200);
    expect(await scrollY(page)).toBe(0);
    await page.getByRole("button", { name: "2번째 행 소감 메모 달기", exact: true }).tap();
    await expect(page.getByTestId("note-dialog")).toBeVisible();
    expect(await scrollY(page)).toBe(0);
  });
});

test("Tab으로 가려진 칸에 가면 보이게 민다", async ({ page, browserName }) => {
  await openTall(page);
  const bar = page.getByTestId("grade-bar");
  const barTop = (await bar.boundingBox())!.y;
  // 붙은 줄에 반 넘게 가리는 첫 교사 의견 칸
  let n = 1;
  while (n < 20) {
    const box = (await page.getByLabel(`${n}번째 행 교사 의견`, { exact: true }).boundingBox())!;
    if (box.y + box.height > barTop) break;
    n++;
  }
  const target = page.getByLabel(`${n}번째 행 교사 의견`, { exact: true });
  await page.getByLabel(`${n - 1}번째 행 항목 점수`, { exact: true }).focus();
  const key = browserName === "webkit" ? "Alt+Tab" : "Tab";
  for (let i = 0; i < 12 && !(await target.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press(key);
  await expect(target).toBeFocused();
  await expect.poll(async () => { const c = (await target.boundingBox())!; return c.y + c.height - (await bar.boundingBox())!.y; }).toBeLessThanOrEqual(0);
});

for (const how of ["뒤로 두 번", "go(-2) 한 번"] as const) {
  test(`건너뛰기 링크를 쓴 뒤 ${how}를 거절하면 주소·화면·쓴 값이 남고, 다시 수락하면 전체 표가 나온다`, async ({ page }) => {
    const s = await seed();
    await loginAsTeacher(page, s.teacher);
    await page.goto(s.base);
    await hydrated(page);
    await page.getByRole("link", { name: "3번 가상3 기록 열기" }).click();
    await isAt(page, 3);
    const skip = page.getByRole("link", { name: "본문으로 건너뛰기" });
    await skip.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#main-content$/);
    await score(page).fill("14");

    const asked: string[] = [];
    let accept = false;
    page.on("dialog", (dialog) => {
      asked.push(dialog.message());
      void (accept ? dialog.accept() : dialog.dismiss());
    });
    const leave = async () => {
      if (how === "go(-2) 한 번") return page.evaluate(() => history.go(-2));
      if (page.url().endsWith("#main-content")) {
        await page.evaluate(() => history.back()); // 같은 화면 안
        await expect(page).toHaveURL(new RegExp(`${s.url(3)}$`));
      }
      await page.evaluate(() => history.back());
    };
    await leave();
    await expect.poll(() => asked.length).toBe(1);
    await expect(page).toHaveURL(new RegExp(`${s.url(3)}(#main-content)?$`));
    await page.waitForTimeout(500); // 잘못 그려지는 것은 거절한 뒤에 온다
    await expect(title(page)).toContainText("3번");
    await expect(score(page)).toHaveValue("14");
    await expect(page.getByTestId("entry-row")).toHaveCount(0);

    accept = true;
    await page.evaluate(() => history.back());
    await expect(page).toHaveURL(new RegExp(`${s.base}$`));
    await expect(page.getByRole("heading", { name: `${TITLE} 학생 기록` })).toBeVisible();
  });
}

test("뒤로 가기를 거절하면 보던 스크롤 자리가 그대로다", async ({ page }) => {
  const s = await seed({ rowCount: 20 });
  await loginAsTeacher(page, s.teacher);
  await page.goto(s.base);
  await hydrated(page);
  await page.getByRole("link", { name: "1번 가상1 기록 열기" }).click();
  await isAt(page, 1);
  await score(page).fill("14");
  await page.evaluate(() => window.scrollTo(0, 120));
  await expect.poll(() => scrollY(page)).toBe(120);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))); // scroll 이벤트가 온 뒤
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.dismiss();
  });
  await page.evaluate(() => history.back());
  await expect.poll(() => asked.length).toBe(1);
  await expect(page).toHaveURL(new RegExp(`${s.url(1)}$`));
  await page.waitForTimeout(500);
  expect(await scrollY(page)).toBe(120);
});

test("서버가 거부해 강조된 칸은 「저장하고 다음」을 다시 막지 않는다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  let reject = true;
  await page.route("**/api/admin/courses/*/entries/*", (route) =>
    reject && route.request().method() === "PATCH" ? route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: "bad_request", message: "값을 확인해 주세요." } }) }) : route.continue(),
  );
  await opinion(page).fill("의견");
  await saveNext(page).click();
  await expect(page.getByTestId("panel-message")).toContainText("값을 확인해 주세요");
  await expect(opinion(page)).toHaveAttribute("aria-invalid", "true");
  reject = false;
  await saveNext(page).click();
  await isAt(page, 3);
});

test("키보드로 「저장하고 다음」을 눌러도 고칠 칸이 있으면 한 번 멈추고, 눌렀다 만 것은 남지 않는다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  const point = page.getByLabel("1번째 행 항목 점수", { exact: true });
  await point.fill("99");
  await saveNext(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("panel-message")).toContainText("고칠 칸");
  await expect(title(page)).toContainText("1번");

  // 단추 위에서 눌렀다가 밖에서 뗀 것은 다음 누름에 남지 않는다
  await point.fill("5");
  const box = (await saveNext(page).boundingBox())!;
  await point.fill("99");
  await page.mouse.move(box.x + 5, box.y + 5);
  await page.mouse.down();
  await page.mouse.move(box.x + 5, box.y - 200);
  await page.mouse.up();
  await point.fill("7"); // 다시 썼다
  await saveNext(page).click();
  await isAt(page, 3);
});

test("넘어가는 동안에는 메모를 열 수 없고, 메모 창이 열려 있으면 넘어가지 않는다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  const memo = page.getByRole("button", { name: "1번째 행 소감 메모 달기" });
  // 창이 열려 있을 때 뒤의 단추가 눌려도 그대로다
  await memo.click();
  await page.getByRole("textbox", { name: /메모 내용/ }).fill("쓰던 메모");
  await saveNext(page).evaluate((el: HTMLButtonElement) => el.click());
  await page.waitForTimeout(500);
  await expect(title(page)).toContainText("1번");
  await expect(page.getByRole("textbox", { name: /메모 내용/ })).toHaveValue("쓰던 메모");
  await page.getByRole("button", { name: "닫기", exact: true }).click();

  let release!: () => void;
  const saved = new Promise<void>((resolve) => (release = resolve));
  let arrive!: () => void;
  const rendered = new Promise<void>((resolve) => (arrive = resolve));
  await page.route("**/api/admin/courses/*/entries/*", async (route) => {
    await saved;
    await route.continue();
  });
  await page.route(`**${s.url(3)}*`, async (route) => {
    await rendered;
    await route.continue();
  });
  await score(page).fill("15");
  await saveNext(page).click();
  await expect(memo).toBeDisabled(); // 저장 중
  release();
  await expect(row(page, 1)).toContainText("15점");
  await expect(memo).toBeDisabled(); // 다음 화면을 읽는 중
  arrive();
  await isAt(page, 3);
});

test("저장 중에 다른 학생을 골랐는데 새 화면이 늦으면: 다음 학생으로 가지 않고, 옛 총점도 남지 않는다", async ({ page }) => {
  const s = await seed({ count: 5, unwritten: [] });
  await open(page, s, 1);
  let release!: () => void;
  const saved = new Promise<void>((resolve) => (release = resolve));
  let arrive!: () => void;
  const delivered = new Promise<void>((resolve) => (arrive = resolve));
  let read!: () => void;
  const serverRead = new Promise<void>((resolve) => (read = resolve));
  await page.route("**/api/admin/courses/*/entries/*", async (route) => {
    await saved;
    await route.continue();
  });
  let first = true;
  await page.route(`**${s.url(4)}*`, async (route) => {
    if (!first) return route.continue();
    first = false;
    const response = await route.fetch(); // 서버는 저장 전에 읽었다
    read();
    await delivered;
    await route.fulfill({ response });
  });
  await score(page).fill("15");
  await saveNext(page).click();
  page.once("dialog", (dialog) => void dialog.accept());
  await row(page, 4).click();
  await serverRead;
  release();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다"); // 아직 1번 화면이다
  await page.waitForTimeout(500);
  arrive();
  await isAt(page, 4);
  await expect(row(page, 1)).toContainText("15점");
  await page.waitForTimeout(500);
  await expect(title(page)).toContainText("4번");
});

test("학생을 옮기면 문서 제목이 번호와 템플릿 이름이고 제목에 초점이 가며 화면은 움직이지 않는다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  await expect(page).toHaveTitle(`1번 ${TITLE} 채점 · classroom`);
  await expect(title(page)).not.toBeFocused(); // 문서를 새로 연 때는 건너뛰기 링크가 먼저다
  await saveNext(page).click();
  await isAt(page, 3);
  await expect(page).toHaveTitle(`3번 ${TITLE} 채점 · classroom`);
  await expect(title(page)).toBeFocused();
  expect(await scrollY(page)).toBe(0);
  await row(page, 4).click();
  await isAt(page, 4);
  await expect(title(page)).toBeFocused();
});

test("뒤로 돌아와 다시 읽을 때 메모만 바뀐 내용을 받고, 그사이 쓴 칸과 총점은 남는다", async ({ page }) => {
  const s = await seed();
  await open(page, s, 1);
  await page.getByRole("button", { name: "1번째 행 소감 메모 달기" }).click();
  await page.getByRole("textbox", { name: /메모 내용/ }).fill("메모만");
  await page.getByRole("button", { name: "메모 저장" }).click();
  await expect(page.getByTestId("note-dialog")).toHaveCount(0);
  await row(page, 3).click();
  await isAt(page, 3);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  await page.route(`**${s.url(1)}*`, async (route) => {
    held = true;
    await gate;
    await route.continue();
  });
  await page.goBack();
  await isAt(page, 1);
  await expect.poll(() => held).toBe(true);
  await expect(page.getByTestId("note-marker")).toHaveCount(0); // 되살아난 옛 화면
  await opinion(page).fill("읽는 동안 쓴 의견");
  await score(page).fill("7");
  release();
  await expect(page.getByTestId("note-marker")).toHaveCount(1);
  await expect(opinion(page)).toHaveValue("읽는 동안 쓴 의견");
  await expect(score(page)).toHaveValue("7");
});
