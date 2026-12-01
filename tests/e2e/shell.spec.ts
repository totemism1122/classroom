import { expect, test, type Page } from "@playwright/test";
import { createStudent } from "./support/fixtures";

// 공통 레이아웃 껍데기(이슈 #8): 접이식 사이드바 240/64px, 상태 기억, 767px 이하 햄버거 서랍.

// 로그인(Argon2id)부터 시작하는 시험이 많아, 부하가 큰 PC의 WebKit에서는 기본 30초가 빠듯하다.
test.describe.configure({ timeout: 60_000 });

const sidebar = (page: Page) => page.locator("#app-sidebar");

async function openCourseHome(page: Page) {
  const student = await createStudent();
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(student.code); // 8자가 되면 자동 제출된다
  await page.waitForURL(/\/courses\//);
  await expect(sidebar(page)).toBeVisible();
  return student;
}

test("사이드바는 펼치면 240px, 접으면 64px 레일이고 새로고침해도 유지된다", async ({ page }) => {
  await openCourseHome(page);
  // 두 프로젝트 모두 1024px 이상이라 기본은 펼침이다
  await expect(sidebar(page)).toHaveCSS("width", "240px");
  await expect(page.getByRole("link", { name: "강좌 홈" })).toHaveAttribute("aria-current", "page");

  await page.getByRole("button", { name: "사이드바 접기" }).click();
  await expect(sidebar(page)).toHaveCSS("width", "64px");
  await expect(page.getByRole("button", { name: "사이드바 펼치기" })).toHaveAttribute("aria-expanded", "false");
  // 레일에서도 메뉴 이름은 접근성 이름으로 남는다(아이콘만 있는 버튼이 아니다)
  await expect(page.getByRole("link", { name: "강좌 홈" })).toBeVisible();

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(sidebar(page)).toHaveCSS("width", "64px");
  expect(await page.evaluate(() => localStorage.getItem("classroom.sidebar"))).toBe("collapsed");

  await page.getByRole("button", { name: "사이드바 펼치기" }).click();
  await expect(sidebar(page)).toHaveCSS("width", "240px");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(sidebar(page)).toHaveCSS("width", "240px");
  expect(await page.evaluate(() => localStorage.getItem("classroom.sidebar"))).toBe("expanded");
});

test("[ 키로 접고 펼친다", async ({ page }) => {
  await openCourseHome(page);
  await page.locator("body").press("[");
  await expect(sidebar(page)).toHaveCSS("width", "64px");
  await page.locator("body").press("[");
  await expect(sidebar(page)).toHaveCSS("width", "240px");
});

test("저장소를 쓸 수 없어도 접기·펼치기는 동작한다", async ({ page }) => {
  await page.addInitScript(() => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    Object.defineProperty(window, "localStorage", { get: blocked, configurable: true });
  });
  await openCourseHome(page);
  await page.getByRole("button", { name: "사이드바 접기" }).click();
  await expect(sidebar(page)).toHaveCSS("width", "64px");
});

test("768px 미만에서는 사이드바가 숨고 햄버거로 서랍이 열린다", async ({ page, browserName }) => {
  await openCourseHome(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(sidebar(page)).toBeHidden();

  await page.getByRole("button", { name: "메뉴", exact: true }).click();
  await expect(sidebar(page)).toBeVisible();
  await expect(sidebar(page)).toHaveCSS("width", "240px");
  await expect(page.getByRole("button", { name: "로그아웃" })).toBeVisible();
  await expect(page.getByRole("button", { name: "닫기", exact: true })).toBeFocused();

  // 열린 서랍은 모달이다: aria-modal, 초점은 서랍 안에서만 돈다(Tab·Shift+Tab 모두)
  await expect(sidebar(page)).toHaveAttribute("aria-modal", "true");
  await expect(sidebar(page)).toHaveAttribute("role", "dialog");
  const focusInsideSidebar = () => page.evaluate(() => !!document.activeElement?.closest("#app-sidebar"));
  // macOS Safari(WebKit) 기본값은 Tab이 폼 컨트롤 사이만 옮긴다. 버튼·링크까지 옮기는 키는 Option+Tab이다.
  const [next, prev] = browserName === "webkit" && process.platform === "darwin" ? ["Alt+Tab", "Alt+Shift+Tab"] : ["Tab", "Shift+Tab"];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press(next);
    expect(await focusInsideSidebar()).toBe(true);
  }
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press(prev);
    expect(await focusInsideSidebar()).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(sidebar(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "메뉴", exact: true })).toBeFocused();

  // 바깥(어두운 배경)을 눌러도 닫힌다
  await page.getByRole("button", { name: "메뉴", exact: true }).click();
  await expect(sidebar(page)).toBeVisible();
  await page.mouse.click(350, 400);
  await expect(sidebar(page)).toBeHidden();
});

test("768~1023px는 접힌 레일이 기본이고, 펼치면 본문 위에 뜬다", async ({ page }) => {
  await openCourseHome(page);
  await page.setViewportSize({ width: 800, height: 768 });
  await expect(sidebar(page)).toHaveCSS("width", "64px");
  const mainBefore = await page.locator("main").boundingBox();

  await page.getByRole("button", { name: "사이드바 펼치기" }).click();
  await expect(sidebar(page)).toHaveCSS("width", "240px");
  const mainAfter = await page.locator("main").boundingBox();
  expect(mainAfter!.x).toBe(mainBefore!.x); // 본문을 밀지 않는다
});

test("수업자료·연습문제·포트폴리오·수행평가는 링크다(이슈 108 이후 학생 메뉴에 자리표시가 없다)", async ({ page }) => {
  await openCourseHome(page);
  const hrefs: Record<string, RegExp> = {
    수업자료: /\/courses\/[^/]+\/materials$/,
    연습문제: /\/courses\/[^/]+\/problems$/,
    포트폴리오: /\/courses\/[^/]+\/portfolio$/,
    수행평가: /\/courses\/[^/]+\/assessment$/,
  };
  for (const [label, href] of Object.entries(hrefs)) await expect(sidebar(page).getByRole("link", { name: label })).toHaveAttribute("href", href);
  await expect(sidebar(page).getByText("준비 중")).toHaveCount(0);
});
