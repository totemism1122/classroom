import { expect, test, type Page } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 이슈 310: 교사 시간표에서 끌어서 시간을 지정한다. iPad·크롬북 둘 다. 열림·닫힘은 보지 않으므로 시험 시계가 필요 없다.

const BOX = "tab-portfolio";

async function openTimeline(page: Page, readOnly = false) {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, readOnly ? await ensureSchoolYear(2095, true) : await ensureSchoolYear(2096));
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/access`);
  const box = page.getByTestId(BOX);
  await box.getByRole("button", { name: "포트폴리오 끌어서 지정" }).click();
  const area = box.getByTestId("week-area");
  await area.evaluate((node) => node.scrollIntoView({ block: "center" }));
  return { box, area };
}

/** 요일(0=일)·분의 화면 좌표. 월요일이 첫 줄이다. */
async function pointOf(page: Page, weekday: number, minute: number) {
  const rect = (await page.getByTestId(BOX).getByTestId(`day-${weekday}`).boundingBox())!;
  return { x: rect.x + (minute / 1440) * rect.width, y: rect.y + rect.height / 2 };
}

type Spot = [weekday: number, minute: number];

async function mouseDrag(page: Page, from: Spot, to: Spot) {
  const a = await pointOf(page, ...from);
  const b = await pointOf(page, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
}

async function expectRow(page: Page, nth: number, weekday: string, start: string, end: string) {
  const box = page.getByTestId(BOX);
  await expect(box.getByLabel(`포트폴리오 ${nth}번째 구간 요일`)).toHaveValue(weekday);
  await expect(box.getByLabel(`포트폴리오 ${nth}번째 구간 시작`)).toHaveValue(start);
  await expect(box.getByLabel(`포트폴리오 ${nth}번째 구간 끝`)).toHaveValue(end);
}

test("끌어서 만들고 옮기고 늘인 값이 입력 칸에 나타나고, 저장해야 반영된다", async ({ page }) => {
  const { box } = await openTimeline(page);
  await mouseDrag(page, [1, 540], [1, 660]);
  await expectRow(page, 1, "1", "09:00", "11:00");
  await expect(box).toContainText("저장하지 않은 변경이 있습니다");
  const guarded = await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(guarded).toBe(true);

  await mouseDrag(page, [1, 600], [3, 660]); // 수요일 한 시간 뒤로
  await expectRow(page, 1, "3", "10:00", "12:00");
  await mouseDrag(page, [3, 720], [3, 780]); // 끝을 늘인다
  await expectRow(page, 1, "3", "10:00", "13:00");
  await mouseDrag(page, [3, 600], [3, 480]); // 시작을 당긴다
  await expectRow(page, 1, "3", "08:00", "13:00");

  await box.getByRole("button", { name: "포트폴리오 시간표 저장" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("포트폴리오 시간표를 저장했습니다");
  await page.reload();
  await expectRow(page, 1, "3", "08:00", "13:00");
});

test("누르기만 하면 만들지 않고, 겹침과 서버가 거절할 값은 저장 전에 알린다", async ({ page }) => {
  const { box } = await openTimeline(page);
  const spot = await pointOf(page, 2, 600);
  await page.mouse.click(spot.x, spot.y);
  await expect(box.getByTestId("week-block")).toHaveCount(0);

  await mouseDrag(page, [2, 540], [2, 660]);
  await mouseDrag(page, [2, 780], [2, 900]);
  await expect(box.getByText("겹치는 구간이 있습니다")).toHaveCount(0);
  await box.getByLabel("포트폴리오 2번째 구간 시작").fill("09:00");
  await expect(box.getByText("겹치는 구간이 있습니다")).toBeVisible();
  await expect(box.getByTestId("window-errors-portfolio")).toHaveText("2번째 구간의 요일·시작이 앞의 구간과 같습니다.");
});

test("읽기 전용 학년도에서는 끌어도 바뀌지 않는다", async ({ page }) => {
  const { box } = await openTimeline(page, true);
  await mouseDrag(page, [1, 540], [1, 660]);
  await expect(box.getByTestId("week-block")).toHaveCount(0);
});

test.describe("터치", () => {
  test.use({ hasTouch: true });

  test("빈 곳은 세로 넘기기에 맡기고 구간 위에서는 옮긴다", async ({ page, browserName }) => {
    const { box } = await openTimeline(page);
    await expect(box.getByTestId("day-1")).toHaveCSS("touch-action", "pan-y");
    await mouseDrag(page, [1, 540], [1, 660]);
    await expect(box.getByTestId("week-block")).toHaveCSS("touch-action", "none");
    if (browserName !== "chromium") return; // 실제 손가락 끌기는 Chromium의 CDP로만 만들 수 있다

    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", point?: { x: number; y: number }) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: point ? [point] : [] });
    const swipe = async (from: { x: number; y: number }, to: { x: number; y: number }, last: "touchEnd" | "touchCancel" = "touchEnd") => {
      await touch("touchStart", from);
      for (let i = 1; i <= 8; i++) await touch("touchMove", { x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 });
      await touch(last);
    };

    // 세로 밀기: 화면이 넘어가고 구간은 생기지 않는다
    const empty = await pointOf(page, 5, 600);
    const before = await page.evaluate(() => window.scrollY);
    await swipe(empty, { x: empty.x, y: empty.y - 150 });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(before);
    await expect(box.getByTestId("week-block")).toHaveCount(1);

    // 가로 끌기: 만든다. 취소되면 끌기 전으로 돌아간다
    await box.getByTestId("week-area").evaluate((node) => node.scrollIntoView({ block: "center" }));
    await swipe(await pointOf(page, 5, 600), await pointOf(page, 5, 720));
    await expectRow(page, 2, "5", "10:00", "12:00");
    await swipe(await pointOf(page, 5, 660), await pointOf(page, 6, 660), "touchCancel");
    await expectRow(page, 2, "5", "10:00", "12:00");
    await swipe(await pointOf(page, 5, 660), await pointOf(page, 6, 660));
    await expectRow(page, 2, "6", "10:00", "12:00");
  });
});
