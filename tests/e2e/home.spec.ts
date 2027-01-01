import { expect, test, type Page } from "@playwright/test";
import { createStudent } from "./support/fixtures";
import { holdScripts } from "./support/hold-scripts";

// 이슈 338(ADR 0040 4절): `/`는 `/login`으로 보내고, 로그인 카드 위에 「학생」「교사」 탭(링크)이 있다.
// 이슈 334에서 첫 화면 카드에 두었던 가운데 정렬 단언은 이 카드(탭 포함)로 옮겼다.

const SCREENS = [
  { path: "/login", heading: "학생 로그인", tab: "학생", input: "#code" },
  { path: "/admin/login", heading: "교사 로그인", tab: "교사", input: "#email" },
] as const;
const TOLERANCE_PX = 2;
const PADDING_PX = 32; // 카드와 화면 위아래 사이의 최소 여백(py-8)

const card = (page: Page) => page.locator("main > div");
const tabs = (page: Page) => page.getByRole("navigation", { name: "로그인 종류" });
const tab = (page: Page, name: string) => tabs(page).getByRole("link", { name, exact: true });
const overflowX = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

test("/는 /login으로 임시(307) 이동한다", async ({ page }) => {
  const response = await page.request.get("/", { maxRedirects: 0 });
  expect(response.status()).toBe(307);
  expect(response.headers().location).toBe("/login");
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { level: 1, name: "학생 로그인" })).toBeVisible();
});

test("로그인한 학생이 /를 열면 자기 강좌 홈으로 간다", async ({ page }) => {
  const student = await createStudent();
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(student.code);
  await page.waitForURL(`**/courses/${student.courseId}`);
  await page.goto("/");
  await expect(page).toHaveURL(new RegExp(`/courses/${student.courseId}\\?notice=signed-in$`));
});

test("학생·교사 탭은 링크이고, 지금 화면의 탭에만 aria-current가 있다", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByRole("tab")).toHaveCount(0);
  for (const [from, to] of [SCREENS, [SCREENS[1], SCREENS[0]]]) {
    await expect(page.getByRole("heading", { level: 1, name: from.heading })).toBeVisible();
    await expect(tab(page, from.tab)).toHaveAttribute("aria-current", "page");
    await expect(tab(page, to.tab)).not.toHaveAttribute("aria-current");
    for (const { tab: name } of SCREENS) expect((await tab(page, name).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await tab(page, to.tab).click();
    await expect(page).toHaveURL(new RegExp(`${to.path}$`));
  }
});

// 마우스를 쓴 뒤의 focus()는 :focus-visible이 아니므로(Chromium) 새로 연 화면에서 잰다(입력란이 초점을 받은 뒤: 키보드 흐름과 같다)
for (const screen of SCREENS) {
  test(`${screen.path}: 탭의 초점 테두리는 accent 바탕에서 흰색, 고른 흰 탭에서 accent다`, async ({ page }) => {
    await page.goto(screen.path);
    await expect(page.locator(screen.input)).toBeFocused();
    for (const { tab: name } of SCREENS) {
      await tab(page, name).focus();
      await expect(tab(page, name)).toHaveCSS("outline-style", "solid");
      await expect(tab(page, name)).toHaveCSS("outline-color", name === screen.tab ? "rgb(17, 94, 89)" : "rgb(255, 255, 255)");
    }
  });
}

// 가운데: 프로젝트 뷰포트(iPad 가로·크롬북)에 더해 네 폭을 모두 잰다. 화면보다 긴 카드는 위 여백만큼 내려온 자리에서 시작한다.
const VIEWPORTS = [
  { width: 1024, height: 768 },
  { width: 1366, height: 768 },
  { width: 768, height: 1024 },
  { width: 375, height: 812 },
];

for (const screen of SCREENS) {
  test(`${screen.path}: 흰 카드가 accent 바탕의 가운데에 있다`, async ({ page }) => {
    await page.goto(screen.path);
    await expect(page.locator("main")).toHaveCSS("background-color", "rgb(17, 94, 89)");
    await expect(page.getByRole("heading", { level: 1 })).toHaveCSS("color", "rgb(31, 35, 40)");
    for (const viewport of [page.viewportSize()!, ...VIEWPORTS]) {
      await page.setViewportSize(viewport);
      const at = `${viewport.width}x${viewport.height}`;
      const box = (await card(page).boundingBox())!;
      expect.soft(Math.abs(box.x + box.width / 2 - viewport.width / 2), `${at} 카드 가로 중심`).toBeLessThanOrEqual(TOLERANCE_PX);
      const top = Math.max(PADDING_PX, (viewport.height - box.height) / 2);
      expect.soft(Math.abs(box.y - top), `${at} 카드 위치`).toBeLessThanOrEqual(TOLERANCE_PX);
      expect.soft(await overflowX(page), `${at} 가로 스크롤`).toBeLessThanOrEqual(0);
    }
  });

  // 화상 키보드가 올라온 것처럼 낮은 화면: 위쪽이 잘려 스크롤로도 닿지 못하면 안 된다
  test(`${screen.path}: 높이 400에서도 카드의 위와 아래에 스크롤로 닿는다`, async ({ page }) => {
    await page.goto(screen.path);
    await expect(page.getByRole("heading", { level: 1, name: screen.heading })).toBeVisible();
    for (const width of [page.viewportSize()!.width, 375]) {
      await page.setViewportSize({ width, height: 400 });
      await page.evaluate(() => window.scrollTo(0, 0));
      const top = (await card(page).boundingBox())!;
      expect(top.height, "카드가 화면보다 길다(잘림을 잴 수 있다)").toBeGreaterThan(400);
      expect(top.y, `${width} 카드 위`).toBeGreaterThanOrEqual(0);
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const bottom = (await card(page).boundingBox())!;
      expect(bottom.y + bottom.height, `${width} 카드 아래`).toBeLessThanOrEqual(400);
    }
  });
}

// 이 기기의 로그인 확인(remember)이 끝나기 전에 교사 탭으로 가면, 늦게 온 성공 응답이 학생 화면으로 끌고 가지 않는다
test("remember 확인 중에 교사 탭을 누르면, 응답이 온 뒤에도 교사 로그인에 머문다", async ({ page, context }) => {
  const student = await createStudent();
  await page.goto("/login");
  await page.getByLabel("이 기기 기억").check();
  await page.getByLabel("개별 코드").fill(student.code);
  await page.waitForURL(`**/courses/${student.courseId}`);
  await context.clearCookies({ name: "__Host-classroom_session" });

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/auth/remember", async (route) => {
    await gate;
    await route.continue();
  });
  const requested = page.waitForRequest((request) => request.url().endsWith("/api/auth/remember"));
  await page.goto("/login");
  await requested;
  await tab(page, "교사").click();
  await expect(page.getByLabel("이메일")).toBeVisible();

  const answered = page.waitForResponse((response) => response.url().endsWith("/api/auth/remember"));
  release();
  expect((await answered).status()).toBe(200); // 성공 응답이어야 이동하지 않는 것이 뜻이 있다
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000); // 문서 이동이 시작됐다면 이 사이에 주소가 바뀐다
  await expect(page).toHaveURL(/\/admin\/login$/);
  await expect(page.getByLabel("이메일")).toBeVisible();
});

test("개인정보 처리 안내는 학생 카드에만 있다", async ({ page }) => {
  const link = page.getByRole("link", { name: "개인정보 처리 안내" });
  await page.goto("/login");
  await expect(card(page).getByRole("link", { name: "개인정보 처리 안내" })).toBeVisible();
  await page.goto("/admin/login");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(link).toHaveCount(0);
});

test("하이드레이션 전에도 탭은 링크이고, 교사 화면은 제출이 잠기며 학생 화면에는 입력 수단이 없다", async ({ page }) => {
  const release = await holdScripts(page);
  try {
    await page.goto("/admin/login", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "로그인" })).toBeDisabled();
    // 교사의 입력란은 잠그지 않는다(ADR 0015: 서버 HTML의 폼은 method=post이고 제출만 막는다)
    await expect(page.getByLabel("이메일")).toBeEditable();
    await expect(tab(page, "교사")).toHaveAttribute("aria-current", "page");
    // JS가 없으면 문서 이동이다. WebKit 시험 브라우저는 청크를 붙잡은 동안 rAF가 돌지 않아 안정 대기를 건너뛴다(force)
    await tab(page, "학생").click({ force: true });
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.locator("form")).toHaveCount(0);
    await expect(page.locator("input")).toHaveCount(0);
    await expect(tab(page, "학생")).toHaveAttribute("aria-current", "page");
  } finally {
    release();
  }
});
