import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, mainNav, openFromManageMenu } from "./support/admin";
import { addStudentsTo, createCourseFor, createStudent, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { hydrated } from "./support/sheets";

// 위쪽 띠와 탭(이슈 337, ADR 0040 1·2절): 첫 줄(48px)은 화면 위에 붙고, 둘째 줄의 탭은 스크롤하면 올라간다.

// 로그인(Argon2id)부터 시작하는 시험이 많아, 부하가 큰 PC의 WebKit에서는 기본 30초가 빠듯하다.
test.describe.configure({ timeout: 60_000 });

const STUDENT_TABS: Record<string, string> = { "강좌 홈": "", 수업자료: "/materials", 연습문제: "/problems", 포트폴리오: "/portfolio", 수행평가: "/assessment" };
const tab = (page: Page, name: string) => mainNav(page).getByRole("link", { name, exact: true });
/** macOS Safari(WebKit) 기본값은 Tab이 폼 컨트롤 사이만 옮긴다. 버튼·링크까지 옮기는 키는 Option+Tab이다. */
const tabKey = (browserName: string) => (browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function openCourseHome(page: Page) {
  const student = await createStudent();
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(student.code); // 8자가 되면 자동 제출된다
  await page.waitForURL(/\/courses\//);
  await hydrated(page);
  return student;
}

test("탭으로 옮겨 다니고 고른 탭이 표시되며 누르는 곳은 44px 이상이다", async ({ page }) => {
  const student = await openCourseHome(page);
  const home = `/courses/${student.courseId}`;
  for (const [label, path] of Object.entries(STUDENT_TABS)) await expect(tab(page, label)).toHaveAttribute("href", `${home}${path}`);
  await expect(mainNav(page).getByRole("link")).toHaveCount(5);
  await expect(tab(page, "강좌 홈")).toHaveAttribute("aria-current", "page");
  for (const [label, path] of Object.entries(STUDENT_TABS)) {
    await tab(page, label).click();
    await expect(page).toHaveURL(`${home}${path}`);
    await expect(tab(page, label)).toHaveAttribute("aria-current", "page");
    await expect(mainNav(page).locator("[aria-current=page]")).toHaveCount(1);
    const box = (await tab(page, label).boundingBox())!;
    expect(box.height, `${label} 높이`).toBeGreaterThanOrEqual(44);
    expect(box.width, `${label} 너비`).toBeGreaterThanOrEqual(44);
  }
  const logout = (await page.getByRole("button", { name: "로그아웃" }).boundingBox())!;
  expect(Math.min(logout.width, logout.height)).toBeGreaterThanOrEqual(44);
});

test("첫 줄은 48px로 스크롤 뒤에도 맨 위에 있고 탭 줄은 올라간다. 인쇄할 때는 띠가 없다", async ({ page }) => {
  await openCourseHome(page);
  await page.setViewportSize({ width: 1024, height: 300 });
  const banner = page.getByRole("banner");
  expect((await banner.boundingBox())!.height).toBe(48);
  expect((await mainNav(page).boundingBox())!.y).toBe(48);
  expect((await mainNav(page).boundingBox())!.height).toBe(48);
  await page.evaluate(() => window.scrollTo(0, 96));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(96);
  expect((await banner.boundingBox())!.y).toBe(0);
  await expect(banner).toBeInViewport();
  await expect(mainNav(page)).not.toBeInViewport();

  await page.emulateMedia({ media: "print" });
  await expect(page.locator("header.sticky")).toBeHidden();
  await expect(page.locator('nav[aria-label="주 메뉴"]')).toBeHidden();
});

test("폭 375에서는 탭 줄만 옆으로 밀리고 고른 탭이 보인다", async ({ page }) => {
  const student = await openCourseHome(page);
  await page.setViewportSize({ width: 375, height: 700 });
  await expect(tab(page, "강좌 홈")).toBeInViewport({ ratio: 1 });
  expect((await page.getByRole("banner").boundingBox())!.height).toBe(48);
  expect(await noSidewaysScroll(page)).toBe(true);

  await page.goto(`/courses/${student.courseId}/assessment`);
  await expect(tab(page, "수행평가")).toBeInViewport({ ratio: 1 });
  expect(await noSidewaysScroll(page)).toBe(true);
  // 첫 탭은 옆으로 밀려 있고, 누르러 갈 수 있다
  await tab(page, "강좌 홈").click();
  await expect(tab(page, "강좌 홈")).toBeInViewport({ ratio: 1 });
  // 로그아웃은 아이콘만 보여도 이름이 남는다
  await expect(page.getByRole("button", { name: "로그아웃" })).toBeInViewport();
});

test("Tab 키로 띠 안을 차례로 옮겨 다닌다", async ({ page, browserName }) => {
  await openCourseHome(page);
  const next = tabKey(browserName);
  await page.keyboard.press(next);
  await expect(page.getByRole("link", { name: "본문으로 건너뛰기" })).toBeFocused();
  await page.keyboard.press(next);
  await expect(page.getByRole("button", { name: "로그아웃" })).toBeFocused();
  for (const label of Object.keys(STUDENT_TABS)) {
    await page.keyboard.press(next);
    await expect(tab(page, label)).toBeFocused();
  }
  await expect(tab(page, "수행평가")).toHaveCSS("outline-style", "solid");
});

// ───────── 교사 ─────────
const OUTSIDE = ["강좌", "라이브러리", "감사 기록", "내 계정"];
const OWNER_ONLY = ["교사 계정", "학교 전체 AI"];
const INSIDE: Record<string, string> = { 명단: "students", 자료: "materials", 문항: "units", "수행평가·포트폴리오": "templates", 시간표: "access", AI: "ai/settings" };
const picker = (page: Page) => page.getByRole("banner").getByRole("button", { name: /강좌 바꾸기/ });
const manage = (page: Page) => page.getByRole("button", { name: "관리", exact: true });

/** 두 학년도의 내 강좌와 다른 교사의 강좌 하나 */
async function seedTeacher(role: "teacher" | "owner" = "teacher") {
  const teacher = await createTeacherAccount("active", role);
  const other = await createTeacherAccount("active");
  const [old, recent] = [await ensureSchoolYear(2041), await ensureSchoolYear(2042)];
  const suffix = crypto.randomUUID().slice(0, 6);
  const past = await createCourseFor(teacher.id, old, { subject: `옛과목${suffix}` });
  const now = await createCourseFor(teacher.id, recent, { subject: `새과목${suffix}` });
  const theirs = await createCourseFor(other.id, recent, { subject: `남의과목${suffix}` });
  return { teacher, past, now, theirs, label: (c: { subject: string }) => `${c.subject} 1학년 1반` };
}

test("강좌 밖의 탭: 관리 교사만 교사 계정·학교 전체 AI가 있고, 첫 줄의 「교사 관리자」는 홈이다", async ({ page }) => {
  const { teacher } = await seedTeacher();
  await loginAsTeacher(page, teacher);
  await expect(mainNav(page).getByRole("link")).toHaveText(OUTSIDE);
  await expect(mainNav(page).locator("[aria-current=page]")).toHaveCount(0);
  for (const name of OUTSIDE) {
    await tab(page, name).click();
    await expect(tab(page, name)).toHaveAttribute("aria-current", "page");
  }
  await page.getByRole("banner").getByRole("link", { name: "교사 관리자" }).click();
  await expect(page).toHaveURL("/admin");

  // 강좌 묶기 화면은 강좌가 아니다
  await page.goto("/admin/courses/links");
  await expect(mainNav(page).getByRole("link")).toHaveText(OUTSIDE);
  await expect(tab(page, "강좌")).toHaveAttribute("aria-current", "page");
  await expect(picker(page)).toHaveCount(0);

  const owner = await createTeacherAccount("active", "owner");
  await page.context().clearCookies();
  await loginAsTeacher(page, owner);
  for (const name of OWNER_ONLY) await expect(tab(page, name)).toBeVisible();
});

test("강좌 안의 탭 여섯 개로 옮기고, 「관리」에 강좌 밖 메뉴와 이메일·역할이 있다", async ({ page }) => {
  const { teacher, now } = await seedTeacher();
  await loginAsTeacher(page, teacher);
  const base = `/admin/courses/${now.id}`;
  await page.goto(`${base}/students`);
  await expect(mainNav(page).getByRole("link")).toHaveText(Object.keys(INSIDE));
  for (const [name, path] of Object.entries(INSIDE)) {
    await tab(page, name).click();
    await expect(page).toHaveURL(`${base}/${path}`);
    await expect(tab(page, name)).toHaveAttribute("aria-current", "page");
    expect((await tab(page, name).boundingBox())!.height, `${name} 높이`).toBeGreaterThanOrEqual(44);
  }
  await page.goto(`${base}/ai/threads`);
  await expect(tab(page, "AI")).toHaveAttribute("aria-current", "page");

  await hydrated(page);
  await manage(page).click();
  const menu = page.getByRole("menu", { name: "관리" });
  await expect(menu.getByRole("menuitem")).toHaveText(OUTSIDE);
  await expect(page.getByRole("banner")).toContainText(teacher.email);
  await expect(page.getByRole("banner")).toContainText("교사");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(manage(page)).toBeFocused();
  await openFromManageMenu(page, "내 계정");
  await expect(page).toHaveURL("/admin/account");
});

test("강좌 고르기: 내 강좌만 최근 학년도부터 보이고, 고르면 같은 탭의 첫 화면으로 간다", async ({ page }) => {
  const { teacher, past, now, theirs, label } = await seedTeacher();
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${now.id}/ai/threads`);
  await hydrated(page);
  await expect(picker(page)).toContainText(label(now));
  await picker(page).click();
  const menu = page.getByRole("menu", { name: "강좌 바꾸기" });
  await expect(menu.getByRole("group")).toHaveCount(2);
  await expect(menu.getByRole("group").first()).toHaveAccessibleName("2042학년도");
  await expect(menu.getByRole("menuitem")).toHaveCount(3); // 두 강좌와 「강좌 목록」
  await expect(menu.getByRole("menuitem").last()).toHaveText("강좌 목록");
  await expect(menu).not.toContainText(theirs.subject);
  await expect(menu.getByRole("menuitem", { name: label(now) })).toHaveAttribute("aria-current", "true");

  // 키보드: 열면 다른 강좌에 초점, 화살표·Home·End, Escape는 단추로
  await expect(menu.getByRole("menuitem", { name: label(past) })).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: "강좌 목록" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: label(now) })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(picker(page)).toBeFocused();

  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: label(past) })).toBeFocused();
  await page.keyboard.press(" ");
  await expect(page).toHaveURL(`/admin/courses/${past.id}/ai/settings`);
  await expect(picker(page)).toContainText(label(past));
  await expect(menu).toBeHidden();

  await tab(page, "문항").click();
  await picker(page).click();
  await menu.getByRole("menuitem", { name: label(now) }).click();
  await expect(page).toHaveURL(`/admin/courses/${now.id}/units`);

  await picker(page).click();
  await menu.getByRole("menuitem", { name: "강좌 목록" }).click();
  await expect(page).toHaveURL("/admin/courses");
});

test("저장하지 않은 것이 있으면 탭·강좌 고르기·관리에서 묻고, 취소하면 머문다", async ({ page }) => {
  const { teacher, past, now, label } = await seedTeacher();
  await addStudentsTo(now.id, [1]);
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${now.id}/students`);
  await hydrated(page);
  let asked = 0;
  page.on("dialog", (dialog) => {
    if (dialog.type() !== "confirm") return void dialog.accept();
    asked += 1;
    void dialog.dismiss();
  });
  await page.getByRole("button", { name: "코드 발급" }).click();
  await expect(page.getByTestId("code-slip").first()).toBeVisible();

  await tab(page, "자료").click();
  await expect.poll(() => asked).toBe(1);
  await picker(page).click();
  await page.getByRole("menuitem", { name: label(past) }).click();
  await expect.poll(() => asked).toBe(2);
  await openFromManageMenu(page, "강좌");
  await expect.poll(() => asked).toBe(3);
  await expect(page).toHaveURL(`/admin/courses/${now.id}/students`);
  await expect(page.getByTestId("code-slip").first()).toBeVisible();
});

test("방금 만든 강좌에 들어가도 강좌 탭이 보인다", async ({ page }) => {
  const { teacher, label } = await seedTeacher();
  await loginAsTeacher(page, teacher);
  await tab(page, "강좌").click();
  await hydrated(page);
  const subject = `방금${crypto.randomUUID().slice(0, 6)}`;
  const db = createTestDb();
  const year = await db.schoolYear.findUniqueOrThrow({ where: { year: 2042 } }).finally(() => db.$disconnect());
  const form = page.getByRole("region", { name: "강좌 만들기" });
  await form.getByLabel("학년도").selectOption(year.id);
  await form.getByLabel("과목").fill(subject);
  await form.getByRole("button", { name: "강좌 만들기" }).click();
  await page.getByRole("link", { name: `${label({ subject })} 명단` }).click();
  await expect(page).toHaveURL(/\/students$/);
  await expect(tab(page, "명단")).toHaveAttribute("aria-current", "page");
  await expect(picker(page)).toContainText(label({ subject }));
});

test("폭 375의 교사 띠도 페이지를 옆으로 밀지 않고 고른 탭이 보인다", async ({ page }) => {
  const { teacher, now } = await seedTeacher("owner");
  await loginAsTeacher(page, teacher);
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto(`/admin/courses/${now.id}/ai/settings`);
  await expect(tab(page, "AI")).toBeInViewport({ ratio: 1 });
  expect((await page.getByRole("banner").boundingBox())!.height).toBe(48);
  await expect(picker(page)).toBeInViewport();
  await expect(manage(page)).toBeInViewport();
  // 알림 목록은 화면 밖으로 나가지 않는다
  await hydrated(page);
  await page.getByRole("button", { name: /^알림/ }).click();
  await expect(page.getByRole("region", { name: "알림 목록" })).toBeInViewport({ ratio: 1 });
});

test("자리가 남으면 강좌 이름을 줄이지 않는다", async ({ page }) => {
  const { teacher, now, label } = await seedTeacher();
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${now.id}/students`);
  const name = picker(page).getByText(label(now));
  expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

/** Tab으로 차례로 옮기며 첫 줄의 단추마다 초점 테두리가 안쪽인지 본다(바깥이면 위는 화면 밖, 아래는 흰 본문이라 잘린다). */
async function expectInsetOutlines(page: Page, browserName: string, names: (string | RegExp)[]) {
  await page.keyboard.press(tabKey(browserName)); // 본문으로 건너뛰기
  for (const name of names) {
    await page.keyboard.press(tabKey(browserName));
    const control = page.getByRole("banner").getByRole("button", { name, exact: true }).or(page.getByRole("banner").getByRole("link", { name, exact: true }));
    await expect(control).toBeFocused();
    await expect(control).toHaveCSS("outline-style", "solid");
    expect(parseFloat(await control.evaluate((el) => getComputedStyle(el).outlineOffset)), `${name}`).toBeLessThan(0);
  }
}

test("첫 줄 단추의 초점 테두리는 안쪽이다", async ({ page, browserName }) => {
  await openCourseHome(page);
  await expectInsetOutlines(page, browserName, ["로그아웃"]);

  const { teacher, now } = await seedTeacher();
  await page.context().clearCookies();
  await loginAsTeacher(page, teacher);
  await page.goto("/admin");
  await hydrated(page);
  await expectInsetOutlines(page, browserName, ["교사 관리자", /^알림/, "로그아웃"]);
  await page.goto(`/admin/courses/${now.id}/students`);
  await hydrated(page);
  await expectInsetOutlines(page, browserName, [/강좌 바꾸기/, "관리", /^알림/, "로그아웃"]);
});

test("지금 강좌를 다시 골라도 초점은 강좌 이름 단추로 돌아온다", async ({ page }) => {
  const { teacher, now, label } = await seedTeacher();
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${now.id}/students`);
  await hydrated(page);
  await picker(page).click();
  await page.getByRole("menuitem", { name: label(now) }).click();
  await expect(page.getByRole("menu", { name: "강좌 바꾸기" })).toBeHidden();
  await expect(picker(page)).toBeFocused();
});

test("강좌 고르기의 긴 과목 이름은 한 줄이고, 폭 375에서도 화면 안이다", async ({ page }) => {
  const { teacher, now } = await seedTeacher();
  await createCourseFor(teacher.id, await ensureSchoolYear(2042), { subject: "통합과학탐구실험", classNo: 2 });
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${now.id}/students`);
  await hydrated(page);
  for (const width of [1024, 375]) {
    await page.setViewportSize({ width, height: 700 });
    await picker(page).click();
    const item = page.getByRole("menuitem", { name: "통합과학탐구실험 1학년 2반" });
    expect((await item.boundingBox())!.height, `한 줄, 폭 ${width}`).toBe(44);
    await expect(page.getByRole("menu", { name: "강좌 바꾸기" })).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
  }
});
