import { expect, test, type Page } from "@playwright/test";
import { closeTabToday, loginStudent, reopenTabToday, seedSheetCourse } from "./support/sheets";

// 이슈 307: 학생 메뉴는 닫힌 탭에 자물쇠를 보이고 읽기가 되는지를 말로 구분한다. 판정은 서버의 GET access다.

const menuLink = (page: Page, label: string) => page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: label });
const lockIn = (page: Page, label: string) => menuLink(page, label).getByTestId("tab-lock");
const VIEW_BLOCKED = "닫힘, 지금은 볼 수 없음";
const READ_ONLY = "닫힘, 읽기만 됨";
/** 온라인 복귀는 다음 확인을 당긴다(30초를 기다리지 않는다). */
const askAgain = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));

test("닫힌 탭에 자물쇠를 보이고 다시 열리면 새로 고치지 않아도 사라진다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  let asked = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith("/access")) asked += 1;
  });
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(page.getByTestId("access-assessment")).toHaveAttribute("data-open", "true");
  await expect(page.getByTestId("tab-lock")).toHaveCount(0);
  expect(asked, "강좌 홈의 안내와 메뉴는 확인 요청 하나를 함께 쓴다").toBe(1);

  await closeTabToday(seed.courseId, "assessment");
  await closeTabToday(seed.courseId, "portfolio");
  // 수업자료·연습문제는 닫혀도 서버가 막지 않으므로(ADR 0024 2절) 표시가 없다
  await closeTabToday(seed.courseId, "materials");
  await closeTabToday(seed.courseId, "problems");
  await askAgain(page);
  await expect(lockIn(page, "수행평가")).toBeVisible();
  await expect(menuLink(page, "수행평가")).toHaveAccessibleName(`수행평가 ${VIEW_BLOCKED}`);
  await expect(menuLink(page, "포트폴리오")).toHaveAccessibleName(`포트폴리오 ${READ_ONLY}`);
  await expect(page.getByTestId("tab-lock")).toHaveCount(2);
  await expect(menuLink(page, "수업자료")).toHaveAccessibleName("수업자료");
  await expect(menuLink(page, "연습문제")).toHaveAccessibleName("연습문제");
  // 눈으로도 다르다: 수행평가는 자물쇠, 포트폴리오는 빗금 친 연필과 「읽기만」
  await expect(lockIn(page, "수행평가").locator("svg.lucide-lock")).toBeVisible();
  await expect(lockIn(page, "포트폴리오").locator("svg.lucide-pencil-off")).toBeVisible();
  await expect(menuLink(page, "포트폴리오").getByText("읽기만", { exact: true })).toBeVisible();

  // 닫혀 있어도 눌리고 지금의 안내가 나온다
  await menuLink(page, "수행평가").click();
  await expect(page).toHaveURL(`/courses/${seed.courseId}/assessment`);
  await expect(page.getByTestId("closed-tab-notice")).toBeVisible();

  await reopenTabToday(seed.courseId, "assessment");
  await askAgain(page);
  await expect(lockIn(page, "수행평가")).toHaveCount(0);
  await expect(lockIn(page, "포트폴리오")).toBeVisible();
});

test("확인 요청이 실패하면 자물쇠를 보이지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  await closeTabToday(seed.courseId, "assessment");
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(lockIn(page, "수행평가")).toBeVisible();
  await page.route("**/api/courses/*/access", (route) => route.fulfill({ status: 500, body: "" }));
  await askAgain(page);
  await expect(page.getByTestId("tab-lock")).toHaveCount(0);
  await page.unroute("**/api/courses/*/access");
  await askAgain(page);
  await expect(lockIn(page, "수행평가")).toBeVisible();
});

test("접은 사이드바와 폭 375 서랍에서도 자물쇠가 보이고 상단은 48px다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  await closeTabToday(seed.courseId, "assessment");
  await closeTabToday(seed.courseId, "portfolio");
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await page.getByRole("button", { name: "사이드바 접기" }).click();
  await expect(page.locator("#app-sidebar")).toHaveCSS("width", "64px");
  await expect(lockIn(page, "수행평가")).toBeVisible();
  await expect(menuLink(page, "수행평가")).toHaveAccessibleName(`수행평가 ${VIEW_BLOCKED}`);
  // 접으면 아이콘만 남는다(「읽기만」은 1px로 숨는다)
  await expect(lockIn(page, "포트폴리오")).toBeVisible();
  expect((await menuLink(page, "포트폴리오").getByText("읽기만", { exact: true }).boundingBox())!.width).toBeLessThanOrEqual(1);
  await expect(menuLink(page, "포트폴리오")).toHaveAccessibleName(`포트폴리오 ${READ_ONLY}`);

  await page.setViewportSize({ width: 375, height: 700 });
  expect((await page.getByRole("banner").boundingBox())!.height).toBe(48);
  await page.getByRole("button", { name: "메뉴", exact: true }).click();
  await expect(lockIn(page, "수행평가")).toBeVisible();
  await expect(menuLink(page, "포트폴리오").getByText("읽기만", { exact: true })).toBeVisible();
});
