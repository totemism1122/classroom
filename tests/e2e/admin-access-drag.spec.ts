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

/** 요일(0=일)·분의 화면 좌표. 월요일이 첫 줄이고, 보이는 시각 범위는 표가 알려 준다. */
async function pointOf(page: Page, weekday: number, minute: number) {
  const area = page.getByTestId(BOX).getByTestId("week-area");
  const [from, to] = [Number(await area.getAttribute("data-from")), Number(await area.getAttribute("data-to"))];
  const rect = (await area.getByTestId(`day-${weekday}`).boundingBox())!;
  return { x: rect.x + ((minute - from) / (to - from)) * rect.width, y: rect.y + rect.height / 2 };
}

/** 선택한 구간의 손잡이를 잡아 `minutes`만큼 끈다. */
async function dragHandle(page: Page, edge: "start" | "end", minutes: number) {
  const handle = (await page.getByTestId(`handle-${edge}`).boundingBox())!;
  const [from, to] = [await pointOf(page, 1, 600), await pointOf(page, 1, 600 + minutes)];
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + (to.x - from.x), y, { steps: 5 });
  await page.mouse.up();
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
  await expect(box.getByTestId("drag-readout")).toHaveText("선택: 수요일 10:00~12:00"); // 놓은 뒤에도 보인다
  await dragHandle(page, "end", 60);
  await expectRow(page, 1, "3", "10:00", "13:00");
  await dragHandle(page, "start", -120);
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

// 이어진 50분 수업 셋: 좁은 폭에서도 옮길 때 길이가 그대로이고, 늘이기는 손잡이로만 한다
for (const width of [375, 1024, 1366]) {
  test(`폭 ${width}: 이어진 50분 구간 셋을 옮기고 늘인다`, async ({ page }) => {
    await page.setViewportSize({ width, height: 768 });
    const { box } = await openTimeline(page);
    for (const [index, [start, end]] of [["09:00", "09:50"], ["09:50", "10:40"], ["10:40", "11:30"]].entries()) {
      await box.getByRole("button", { name: "포트폴리오 구간 추가" }).click();
      await box.getByLabel(`포트폴리오 ${index + 1}번째 구간 시작`).fill(start);
      await box.getByLabel(`포트폴리오 ${index + 1}번째 구간 끝`).fill(end);
    }
    await box.getByTestId("week-area").evaluate((node) => node.scrollIntoView({ block: "center" }));
    await expect(box.getByTestId("handle-end")).toHaveCount(0);

    await mouseDrag(page, [1, 625], [2, 625]); // 가운데 구간을 화요일로
    await expectRow(page, 2, "2", "09:50", "10:40");
    const near = await pointOf(page, 1, 565); // 첫 구간의 가운데에서 6px 옆
    const later = await pointOf(page, 1, 685);
    await page.mouse.move(near.x + 6, near.y);
    await page.mouse.down();
    await page.mouse.move(later.x + 6, later.y, { steps: 5 });
    await page.mouse.up();
    await expectRow(page, 1, "1", "11:00", "11:50");

    await mouseDrag(page, [1, 650], [1, 649]); // 셋째를 누르기만 한다(옮긴 첫 구간과 겹치지 않는 곳)
    await expect(box.getByTestId("drag-readout")).toContainText("10:40~11:30");
    await dragHandle(page, "start", -60);
    await expectRow(page, 3, "1", "09:40", "11:30");
    await dragHandle(page, "end", 60);
    await expectRow(page, 3, "1", "09:40", "12:30");
    await expect(box.getByTestId("week-block")).toHaveCount(3);
  });
}

test("끄는 중에 Esc·잡기 놓침·눌리지 않은 움직임이 오면 처음 값으로 되돌린다", async ({ page }) => {
  const { box } = await openTimeline(page);
  await mouseDrag(page, [1, 540], [1, 660]);
  const area = box.getByTestId("week-area");
  await area.evaluate((node) => node.addEventListener("pointerdown", (e) => ((node as HTMLElement).dataset.pointer = String((e as PointerEvent).pointerId)), true));

  const start = async () => {
    const from = await pointOf(page, 1, 600);
    const to = await pointOf(page, 3, 720);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await expectRow(page, 1, "3", "11:00", "13:00");
    return to;
  };
  const restored = async (at: { x: number; y: number }) => {
    await expectRow(page, 1, "1", "09:00", "11:00");
    await page.mouse.move(at.x + 40, at.y);
    await page.mouse.up();
    await expectRow(page, 1, "1", "09:00", "11:00");
  };

  let at = await start();
  await page.keyboard.press("Escape");
  await restored(at);

  at = await start();
  await area.evaluate((node) => node.releasePointerCapture(Number((node as HTMLElement).dataset.pointer)));
  await page.mouse.move(at.x + 5, at.y);
  await restored(at);

  at = await start();
  await area.evaluate((node, point) => node.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: Number((node as HTMLElement).dataset.pointer), buttons: 0, clientX: point.x, clientY: point.y })), at);
  await restored(at);
});

test.describe("터치", () => {
  test.use({ hasTouch: true });

  test("선택하지 않은 구간을 밀면 값이 그대로이고 화면이 넘어가며, 눌러 선택한 구간만 끌린다", async ({ page, browserName }) => {
    const { box } = await openTimeline(page);
    await expect(box.getByTestId("day-1")).toHaveCSS("touch-action", "pan-y");
    await mouseDrag(page, [5, 540], [5, 660]);
    const block = box.getByTestId("week-block");
    await mouseDrag(page, [2, 600], [2, 601]); // 빈 곳을 눌러 선택을 푼다
    await expect(block).toHaveCSS("touch-action", "pan-y");
    if (browserName !== "chromium") return; // 실제 손가락 끌기는 Chromium의 CDP로만 만들 수 있다

    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", point?: { x: number; y: number }) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: point ? [point] : [] });
    const swipe = async (from: { x: number; y: number }, to: { x: number; y: number }, last: "touchEnd" | "touchCancel" = "touchEnd") => {
      await touch("touchStart", from);
      for (let i = 1; i <= 8; i++) await touch("touchMove", { x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 });
      await touch(last);
    };
    const center = () => box.getByTestId("week-area").evaluate((node) => node.scrollIntoView({ block: "center" }));

    // 선택 전: 세로로 밀면 화면이 넘어가고, 가로로 밀어도 값이 안 바뀐다
    const onBlock = await pointOf(page, 5, 600);
    const before = await page.evaluate(() => window.scrollY);
    await swipe(onBlock, { x: onBlock.x, y: onBlock.y - 100 });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(before);
    await expectRow(page, 1, "5", "09:00", "11:00");
    await center();
    await swipe(await pointOf(page, 5, 600), await pointOf(page, 5, 720));
    await expectRow(page, 1, "5", "09:00", "11:00");

    // 눌러 선택하면 끌린다. 취소되면 끌기 전으로 돌아간다
    const tap = await pointOf(page, 5, 600);
    await swipe(tap, tap);
    await expect(block).toHaveCSS("touch-action", "none");
    await swipe(await pointOf(page, 5, 600), await pointOf(page, 6, 660), "touchCancel");
    await expectRow(page, 1, "5", "09:00", "11:00");
    await swipe(await pointOf(page, 5, 600), await pointOf(page, 6, 660));
    await expectRow(page, 1, "6", "10:00", "12:00");

    // 빈 곳의 가로 끌기는 새 구간을 만든다
    await swipe(await pointOf(page, 2, 600), await pointOf(page, 2, 720));
    await expectRow(page, 2, "2", "10:00", "12:00");
  });
});
