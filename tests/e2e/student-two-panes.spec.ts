import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { loginStudent, openGrid, seedSheetCourse } from "./support/sheets";

// 수업자료와 연습문제의 두 칸(이슈 339, ADR 0040 3·6절). iPad(1024×768)·크롬북(1366×768) 모두에서 돈다.
// 외부 영상 호스트는 가짜 문서로 답하고 요청 수를 센다.

test.use({ serviceWorkers: "block" });

const YEAR = 2088;
const VIDEO = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const EMBED_HOST = "www.youtube-nocookie.com";
const WIDE = { width: 1024, height: 768 };
const LONG_TITLE = "아주아주긴제목은띄어쓰기없이이어져도칸을넓히지않고줄을바꿔야합니다아주아주긴제목은띄어쓰기없이이어져도칸을넓히지않고줄을바꿔야합니다";

type Seed = { courseId: string; code: string; firstId: string; lastId: string };

/** 영상자료 12건(첫 글에 영상 첨부와 본문, 비공개 1건 더)과 학생 한 명. */
async function seedMaterials(): Promise<Seed> {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [3]);
  const db = createTestDb();
  try {
    const at = (n: number) => new Date(Date.now() - n * 3600_000);
    const put = (title: string, n: number, extra: { published?: boolean; bodyMd?: string } = {}) =>
      db.material.create({ data: { courseId: course.id, category: "video", title, published: extra.published ?? true, createdAt: at(n), updatedAt: at(n), bodyMd: extra.bodyMd ?? "" } });
    const first = await put("첫 영상 강의", 1, { bodyMd: "첫 글의 본문입니다." });
    await db.materialFile.create({ data: { materialId: first.id, kind: "video_link", title: "강의 영상", externalUrl: VIDEO, sort: 0 } });
    await put("공개 전 비밀 강의", 0, { published: false });
    await put(LONG_TITLE, 2);
    for (let n = 3; n <= 11; n++) await put(`강의 ${n}`, n);
    const last = await put("마지막 강의", 12);
    return { courseId: course.id, code: student.code, firstId: first.id, lastId: last.id };
  } finally {
    await db.$disconnect();
  }
}

/** 영상 호스트를 가짜로 답하고, 그쪽으로 나간 요청을 모은다. */
async function watchExternal(page: Page): Promise<string[]> {
  const requests: string[] = [];
  await page.context().route(
    (url) => url.host === EMBED_HOST,
    (route) => {
      requests.push(route.request().url());
      return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>stub</title>" });
    },
  );
  return requests;
}

const list = (page: Page) => page.getByRole("list", { name: "영상자료 목록" });
const row = (page: Page, title: string) => page.getByTestId("material-item").filter({ hasText: title });
const content = (page: Page) => page.getByTestId("material-content");
const listPath = (seed: Seed) => `/courses/${seed.courseId}/materials`;

test("1024px 이상: 목록 옆에 첫 글이 보이고 주소는 그대로이며, 고른 글은 주소에 남아 새로고침·뒤로 가기가 된다", async ({ page }) => {
  const seed = await seedMaterials();
  const external = await watchExternal(page);
  await loginStudent(page, seed.code, seed.courseId);
  await page.setViewportSize(WIDE);
  await page.goto(listPath(seed));
  await expect(page).toHaveURL(listPath(seed));
  await expect(content(page).getByRole("heading", { level: 2, name: "첫 영상 강의" })).toBeVisible();
  await expect(content(page).getByTestId("material-body")).toContainText("첫 글의 본문입니다.");
  await expect(content(page).getByTestId("video-frame")).toBeVisible();
  await expect.poll(() => external.length).toBeGreaterThan(0);
  await expect(row(page, "첫 영상 강의")).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(page.locator("main")).not.toContainText("공개 전 비밀 강의");

  const columns = async () => ({ left: (await list(page).boundingBox())!, right: (await content(page).boundingBox())! });
  const { left, right } = await columns();
  expect(Math.round(left.width)).toBeLessThanOrEqual(320);
  expect(left.x + left.width).toBeLessThanOrEqual(right.x);

  await row(page, "강의 5").click();
  await page.waitForURL(/\/materials\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1, name: "강의 5" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(row(page, "강의 5")).toHaveAttribute("aria-current", "page");
  await expect(list(page).locator("[aria-current]")).toHaveCount(1);
  await expect(page.getByRole("link", { name: "수업자료 목록" })).toBeVisible();
  await page.reload();
  await expect(row(page, "강의 5")).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect(page).toHaveURL(listPath(seed));
  await expect(content(page).getByRole("heading", { level: 2, name: "첫 영상 강의" })).toBeVisible();

  await page.emulateMedia({ media: "print" });
  await expect(list(page)).toBeHidden();
  await page.emulateMedia({ media: "screen" });
});

test("1023px 이하: 목록만 보이고 첫 글의 첨부 요청이 나가지 않으며, 창을 넓혔다 줄여도 맞는다", async ({ page }) => {
  const seed = await seedMaterials();
  const external = await watchExternal(page);
  await loginStudent(page, seed.code, seed.courseId);
  for (const width of [1023, 768, 375]) {
    await page.setViewportSize({ width, height: 768 });
    await page.goto(listPath(seed));
    await page.waitForLoadState("networkidle");
    await expect(list(page)).toBeVisible();
    await expect(content(page)).toBeHidden();
    await expect(page.locator("iframe"), `폭 ${width}`).toHaveCount(0);
    await expect(list(page).locator("[aria-current]"), "보지 않는 글은 고른 줄이 아니다").toHaveCount(0);
    await expect(page.getByRole("heading", { level: 2, name: "첫 영상 강의" })).toHaveCount(0); // 낭독기에도 없다
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "가로로 넘치지 않는다").toBeLessThanOrEqual(width);
  }
  expect(external, "좁은 화면의 외부 요청").toEqual([]);
  // 서버 HTML에는 첨부가 없다(화면 폭을 모른다)
  expect(await (await page.request.get(listPath(seed))).text()).not.toContain("<iframe");

  await page.setViewportSize(WIDE);
  await expect(content(page).getByTestId("video-frame")).toBeVisible();
  await expect.poll(() => external.length).toBeGreaterThan(0);
  await page.setViewportSize({ width: 1023, height: 768 });
  await expect(page.locator("iframe")).toHaveCount(0);
  await page.setViewportSize(WIDE);
  await expect(content(page).getByTestId("video-frame")).toBeVisible();

  // 글 화면은 한 칸이면 글만, 돌아가는 링크로 목록에 간다
  await page.setViewportSize({ width: 768, height: 768 });
  await page.goto(`${listPath(seed)}/${seed.firstId}`);
  await expect(page.getByTestId("video-frame")).toBeVisible();
  await expect(list(page)).toBeHidden();
  await page.getByRole("link", { name: "수업자료 목록" }).click();
  await page.waitForURL(`**${listPath(seed)}?tab=video`);
  await expect(list(page)).toBeVisible();
});

test("고른 글이 목록의 보이는 자리에 온다", async ({ page }) => {
  const seed = await seedMaterials();
  await watchExternal(page);
  await loginStudent(page, seed.code, seed.courseId);
  await page.setViewportSize({ width: 1024, height: 500 });
  await page.goto(`${listPath(seed)}/${seed.lastId}`);
  await expect(row(page, "마지막 강의")).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY), "페이지는 밀지 않는다").toBe(0);
});

test("자료가 없으면 안내만 있다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [3]);
  await loginStudent(page, student.code, course.id);
  await page.goto(`/courses/${course.id}/materials`);
  await expect(page.getByText("아직 올라온 영상자료가 없습니다.")).toBeVisible();
  await expect(content(page)).toHaveCount(0);
  // 빈 칸을 남기지 않고 한 칸으로 그린다
  const column = (await page.getByRole("navigation", { name: "자료 분류" }).locator("xpath=..").boundingBox())!;
  const main = (await page.locator("#main-content").boundingBox())!;
  expect(column.width).toBeGreaterThan(main.width * 0.8);
});

const scrollTop = (page: Page) => list(page).evaluate((node) => (node.closest("[data-list-column]") as HTMLElement).scrollTop);
const scrollList = (page: Page, top: number) => list(page).evaluate((node, value) => ((node.closest("[data-list-column]") as HTMLElement).scrollTop = value), top);

test("목록을 내려 본 자리는 창 높이가 바뀌거나 글을 눌러도 그대로다", async ({ page }) => {
  const seed = await seedMaterials();
  await watchExternal(page);
  await loginStudent(page, seed.code, seed.courseId);
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.goto(listPath(seed));
  await page.waitForLoadState("networkidle");
  await scrollList(page, 200); // 고른 첫 글은 위로 밀려 보이지 않는다
  await page.setViewportSize({ width: 1024, height: 560 });
  await page.waitForTimeout(500);
  expect(await scrollTop(page), "창 높이만 바뀌었다").toBe(200);

  const target = row(page, "강의 6");
  const before = (await target.boundingBox())!.y;
  await target.click();
  await page.waitForURL(/\/materials\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1, name: "강의 6" })).toBeVisible();
  await page.waitForTimeout(500);
  expect(await scrollTop(page), "누른 줄은 보던 자리에").toBe(200);
  expect(Math.abs((await target.boundingBox())!.y - before)).toBeLessThan(2);
});

test("넓은 화면의 목록에서 인쇄하면 첫 글이 찍히고, 첨부를 다시 만들지 않는다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "page.pdf는 Chromium만 된다");
  const seed = await seedMaterials();
  const external = await watchExternal(page);
  await loginStudent(page, seed.code, seed.courseId);
  await page.setViewportSize(WIDE);
  await page.goto(listPath(seed));
  const frame = content(page).locator("iframe");
  await expect(frame).toHaveCount(1);
  await page.waitForLoadState("networkidle");
  await frame.evaluate((node) => Object.assign(node, { kept: true }));
  const requested = external.length;

  const pdf = await page.pdf({ format: "A4" });
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await getDocument({ data: new Uint8Array(pdf) }).promise;
  let text = "";
  for (let n = 1; n <= document.numPages; n++) {
    text += (await (await document.getPage(n)).getTextContent()).items.map((item) => ("str" in item ? item.str : "")).join("");
  }
  expect(text.replace(/\s/g, "")).toContain("첫글의본문입니다");
  await page.waitForTimeout(500);
  expect(await frame.evaluate((node) => "kept" in node), "같은 iframe").toBe(true);
  expect(external.length, "다시 요청하지 않는다").toBe(requested);
});

test("연습문제: 1024px 이상은 소단원 목록에서 고르고, 그보다 좁으면 고르는 칸을 쓴다. 문항은 하나만 있다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  await loginAsTeacher(page, teacher);
  const origin = new URL(page.url()).origin;
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(path, { data, headers: { origin } });
    expect(res.status(), `${path}: ${await res.text()}`).toBeLessThan(300);
    return (await res.json()) as Record<string, { id: string }>;
  };
  for (const [chapter, section, title] of [["1. 수와 식", "1-1", "다항식"], ["1. 수와 식", "1-2", LONG_TITLE], ["2. 방정식", "2-1", "일차방정식"]]) {
    const { unit } = await post(`/api/admin/courses/${course.id}/units`, { chapter, section, title });
    await post(`/api/admin/courses/${course.id}/units/${unit.id}/problems`, { difficulty: "low", bodyMd: `${section} 문항 본문`, published: true });
  }
  const [student] = await addStudentsTo(course.id, [4]);
  await page.context().clearCookies();
  await loginStudent(page, student.code, course.id);
  await page.setViewportSize(WIDE);
  await page.goto(`/courses/${course.id}/problems`);

  const units = page.getByRole("navigation", { name: "소단원 목록" });
  const select = page.locator("#unit-select");
  await expect(page.getByTestId("problem-body")).toContainText("1-1 문항 본문");
  await expect(units).toContainText("1. 수와 식");
  await expect(units).toContainText("2. 방정식");
  await expect(select).toBeHidden();
  await expect(units.getByRole("button", { name: /1-1 다항식/ })).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  const button = units.getByRole("button", { name: /2-1 일차방정식/ });
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await button.click();
  await expect(page.getByTestId("problem-body")).toContainText("2-1 문항 본문");
  await expect(page.getByTestId("problem-body")).toHaveCount(1);
  await expect(button).toHaveAttribute("aria-current", "true");
  await expect(units.locator("[aria-current]")).toHaveCount(1);
  const left = (await units.boundingBox())!;
  expect(left.x + left.width).toBeLessThanOrEqual((await page.getByTestId("problem-surface").boundingBox())!.x);

  for (const width of [1023, 375]) {
    await page.setViewportSize({ width, height: 768 });
    await expect(units).toBeHidden();
    await expect(select).toBeVisible();
    await expect(select).toHaveValue(/.+/);
    await expect(select.locator("option:checked")).toContainText("2-1 일차방정식");
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "가로로 넘치지 않는다").toBeLessThanOrEqual(width);
  }
});

test("표의 문항 고르기 창은 넓은 화면에서도 지금 모양(소단원 고르는 칸)이다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  const db = createTestDb();
  try {
    const unit = await db.unit.create({ data: { courseId: seed.courseId, chapter: "1. 수와 식", section: "1-1", title: "다항식", sort: 1 } });
    await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "창 문항", published: true, sort: 1 } });
  } finally {
    await db.$disconnect();
  }
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await page.setViewportSize(WIDE);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.getByRole("button", { name: /문항 고르기/ }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("소단원")).toBeVisible();
  await expect(dialog.getByRole("navigation", { name: "소단원 목록" })).toHaveCount(0);
});
