import { expect, test, type Page, type Route } from "@playwright/test";
import { createStudent } from "./support/fixtures";

// 강좌 홈(이슈 322): `/access` 응답이 늦거나 실패해도 먼저 보인 누를 것(메뉴·내려받기 둘·개인정보 안내 등)이 밀리지 않는다. iPad·크롬북.

test.use({ serviceWorkers: "block" }); // 응답을 붙잡으려면 요청이 화면에서 바로 나가야 한다

const ACCESS = "**/api/courses/*/access";

/** 화면의 누를 것과 그 자리·크기 */
const places = (page: Page) =>
  page.locator("a[href]:visible, button:visible").evaluateAll((nodes) =>
    nodes.map((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return `${node.textContent?.trim()} @ ${Math.round(x)},${Math.round(y)} ${Math.round(width)}x${Math.round(height)}`;
    }),
  );

/** 로그인해 강좌 홈에 온 뒤 첫 `/access` 요청을 붙잡아 돌려준다. */
async function openHomeHoldingAccess(page: Page): Promise<Route> {
  const student = await createStudent();
  let hold!: (route: Route) => void;
  const held = new Promise<Route>((resolve) => (hold = resolve));
  await page.route(ACCESS, (route) => hold(route));
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(student.code);
  await page.waitForURL(`**/courses/${student.courseId}`);
  for (const name of ["내 작성 자료 내려받기", "내 작성 사진 내려받기", "개인정보 처리 안내"]) await expect(page.getByRole("link", { name })).toBeVisible();
  return held;
}

test("`/access` 응답이 늦게 와도 누를 것의 자리가 그대로다", async ({ page }) => {
  const route = await openHomeHoldingAccess(page); // 요청이 나갔으니 화면은 살아 있다
  const before = await places(page);
  const response = page.waitForResponse(ACCESS);
  await route.continue();
  await response;
  await expect(page.getByTestId("course-access")).toBeVisible();
  expect(await places(page)).toEqual(before);
});

test("`/access` 요청이 실패해도 수업 시간 안내가 서버가 그린 대로 있고 누를 것이 밀리지 않는다", async ({ page }) => {
  const route = await openHomeHoldingAccess(page);
  await expect(page.getByTestId("access-assessment")).toContainText("수행평가");
  const before = await places(page);
  const failed = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/access"));
  await route.abort();
  await failed;
  await expect(page.getByTestId("course-access")).toBeVisible();
  expect(await places(page)).toEqual(before);
});
