import { expect, test, type Locator } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { exclusiveClock, serverClockNow, setServerClock } from "./support/clock";
import { ASSESSMENT_TITLE, PORTFOLIO_TITLE, closeTabToday, giveClosedTimetable, loginStudent, openGrid, openTabForSeconds, pendingDump, pendingKeys, readEntry, reopenTabToday, saveState, seedSheetCourse } from "./support/sheets";

// 이슈 145: 학생 화면의 시간 외 안내·종료 1분 전 경고·종료 순간의 입력 보존·다시 열림. iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다(시계 프로젝트).
// 서버 시계는 시험 시계(ADR 0025)로 월요일 한낮에 맞춘다: 닫힌 시간표(내일 요일 구간)에 manual_opens 끝 시각을 서버 시계 기준 초 단위로 넣어 종료 경계를 정확히 만든다.
// 화면은 서버의 GET access 응답으로만 시간을 안다. 열린 시간을 짧게 잡아(경고 시험 약 70초, 종료 시험 약 30초) 실제로 기다리는 시간은 예전 약 4분에서 줄었다.
// 다른 spec과 학년도가 겹치지 않게 2097을 쓴다(이슈 #161).

test.describe.configure({ timeout: 240_000 });
exclusiveClock(test); // 시계는 프로젝트마다 하나라 이 프로젝트의 다른 spec 파일과 번갈아 쓴다

const YEAR = 2097;
const NAME_CELL = "1번째 행 이름";
/** 월요일 한낮. 내일(화)·오늘(월) 요일이 늘 같아 시간표 시험이 결정적이다. */
const MONDAY = { at: "2027-04-12T10:00:00+09:00" };

test.beforeEach(async ({}, info) => setServerClock(info, MONDAY));

test("종료 1분 전에 경고가 나오고 경고 중에도 쓰면 저장된다", async ({ page }, info) => {
  const at = () => serverClockNow(info);
  const seed = await seedSheetCourse(1, YEAR);
  const student = seed.students[0];
  await giveClosedTimetable(seed.courseId, "assessment", at());
  await openTabForSeconds(seed.courseId, "assessment", 300, at());
  await loginStudent(page, student.code, seed.courseId);
  await expect(page.getByTestId("access-assessment")).toHaveAttribute("data-open", "true"); // 강좌 홈의 수업 시간 안내
  await openTabForSeconds(seed.courseId, "assessment", 70, at()); // 화면을 열기 직전에 70초 뒤로 줄인다: 열자마자 종료 1분 전 안이다
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  const warning = page.getByTestId("closing-warning");
  await expect(warning).toBeVisible({ timeout: 30_000 });
  await expect(warning).toContainText("수행평가 시간이");
  await expect(warning).toContainText("뒤에 끝납니다");

  // 경고 중에도 쓸 수 있고 저장된다
  await page.getByLabel(NAME_CELL, { exact: true }).fill("종료 전에 쓴 값");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? ""), { timeout: 20_000 }).toContain("종료 전에 쓴 값");
});

test("종료 순간의 입력은 서버나 이 기기에 남고, 다시 열리면 이어서 저장된다", async ({ page }, info) => {
  const at = () => serverClockNow(info);
  const seed = await seedSheetCourse(1, YEAR);
  const student = seed.students[0];
  await giveClosedTimetable(seed.courseId, "assessment", at());
  await openTabForSeconds(seed.courseId, "assessment", 300, at());
  await loginStudent(page, student.code, seed.courseId);
  await openTabForSeconds(seed.courseId, "assessment", 30, at()); // 화면을 열기 직전에 30초 뒤로 줄인다
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  // 종료 몇 초 전에 입력해 둔다(자동 저장 디바운스 2초가 종료와 겹친다)
  await expect.poll(async () => Number(((await page.getByTestId("closing-remaining").textContent()) ?? "99").replace(/\D/g, "")), { timeout: 40_000 }).toBeLessThanOrEqual(4);
  await page.getByLabel(NAME_CELL, { exact: true }).fill("종료 순간 입력");

  // 종료: 안내가 나오고 입력은 닫히지만 쓰던 값은 화면에 그대로 있다
  await expect(page.getByTestId("closed-banner")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toBeDisabled();
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toHaveValue("종료 순간 입력");
  await expect(page.getByRole("button", { name: "제출" })).toBeDisabled();
  // 마지막 입력은 서버에 저장됐거나(종료 전에 끝남) 이 기기에 보관돼 있다(서버가 423으로 막은 경우)
  await expect
    .poll(async () => `${JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? "")}${(await pendingKeys(page)).length > 0 ? await pendingDump(page) : ""}`, { timeout: 20_000 })
    .toContain("종료 순간 입력");

  // 다시 열리면(교사가 지금 열기) 입력이 열리고 이어서 저장된다
  await openTabForSeconds(seed.courseId, "assessment", 300, at());
  await expect(page.getByTestId("closed-banner")).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toBeEnabled();
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 30_000 });
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? ""), { timeout: 20_000 }).toContain("종료 순간 입력");
  await page.getByLabel(NAME_CELL, { exact: true }).fill("다시 열린 뒤 이어서");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? ""), { timeout: 20_000 }).toContain("다시 열린 뒤 이어서");
});

test("화면이 아직 열려 있다고 믿는 사이 서버가 닫혔으면(423) 입력은 이 기기에 남고, 열린 뒤 다시 시도하면 저장된다", async ({ page }, info) => {
  const seed = await seedSheetCourse(1, YEAR);
  const student = seed.students[0];
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await closeTabToday(seed.courseId, "assessment", serverClockNow(info)); // 화면은 30초마다 묻는다: 그 전에 서버가 먼저 닫았다

  await page.getByLabel(NAME_CELL, { exact: true }).fill("닫힌 뒤에 쓴 값");
  await page.getByLabel(NAME_CELL, { exact: true }).blur();
  await expect(saveState(page)).toHaveAttribute("data-state", "closed", { timeout: 20_000 });
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toHaveValue("닫힌 뒤에 쓴 값");
  await expect.poll(async () => (await pendingKeys(page)).length).toBeGreaterThan(0);
  expect(await readEntry(seed.assessmentId, student.id)).toBeNull(); // 서버에는 없다

  await reopenTabToday(seed.courseId, "assessment", serverClockNow(info));
  await page.getByRole("button", { name: "다시 시도" }).click();
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? ""), { timeout: 20_000 }).toContain("닫힌 뒤에 쓴 값");
});

test("수행평가가 시간 밖이면 안내에 다음 열림이 보이고, 열리면 화면이 저절로 목록으로 바뀐다. 포트폴리오는 읽을 수 있고 쓰기만 닫힌다", async ({ page }, info) => {
  const seed = await seedSheetCourse(1, YEAR);
  await giveClosedTimetable(seed.courseId, "assessment", serverClockNow(info));
  await giveClosedTimetable(seed.courseId, "portfolio", serverClockNow(info));
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(page.getByTestId("access-assessment")).toHaveAttribute("data-open", "false");
  await expect(page.getByTestId("access-assessment")).toContainText("다음 열림");
  await expect(page.getByTestId("access-materials")).toHaveAttribute("data-open", "true"); // 시간표 없는 탭은 열림

  await page.goto(`/courses/${seed.courseId}/assessment`);
  await expect(page.getByTestId("closed-tab-notice")).toContainText("수행평가");
  await expect(page.getByTestId("closed-tab-opens-at")).toContainText("다음에 열리는 시각");
  await expect(page.getByText(ASSESSMENT_TITLE)).toHaveCount(0);

  await openTabForSeconds(seed.courseId, "assessment", 300, serverClockNow(info)); // 교사가 지금 열기
  await expect(page.getByTestId("sheet-item")).toContainText(ASSESSMENT_TITLE, { timeout: 45_000 });
  await expect(page.getByTestId("closed-tab-notice")).toHaveCount(0);

  // 포트폴리오: 표는 읽을 수 있고 입력만 닫혀 있다
  await page.goto(`/courses/${seed.courseId}/portfolio/${seed.portfolioId}`);
  await expect(page.getByRole("heading", { name: PORTFOLIO_TITLE })).toBeVisible(); // 읽기는 열려 있다
  await expect(page.getByTestId("closed-banner")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "행 추가" })).toBeDisabled();
});

test("긴 글 창을 연 채로 종료되면 더 써지지 않고, 다시 열려도 종료 뒤에 쓰려던 글은 서버로 가지 않는다", async ({ page }, info) => {
  const seed = await seedSheetCourse(1, YEAR);
  const student = seed.students[0];
  await giveClosedTimetable(seed.courseId, "assessment", serverClockNow(info));
  await openTabForSeconds(seed.courseId, "assessment", 300, serverClockNow(info));
  await loginStudent(page, student.code, seed.courseId);
  await openTabForSeconds(seed.courseId, "assessment", 30, serverClockNow(info)); // 화면을 열기 직전에 30초 뒤로 줄인다
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  await page.getByRole("button", { name: /1번째 행 소감/ }).click();
  const area = page.getByRole("dialog").getByRole("textbox");
  await area.fill("종료 전 글");
  await expect(page.getByTestId("closed-banner")).toBeVisible({ timeout: 60_000 });
  await expect(area).toHaveAttribute("readonly", "");
  await area.pressSequentially("종료 뒤 글", { delay: 20 });
  await expect(area).toHaveValue("종료 전 글");

  await openTabForSeconds(seed.courseId, "assessment", 300, serverClockNow(info)); // 다시 열림
  await expect(page.getByTestId("closed-banner")).toHaveCount(0, { timeout: 60_000 });
  await expect(area).not.toHaveAttribute("readonly", "");
  await page.getByRole("dialog").getByRole("button", { name: "완료" }).click();
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 30_000 });
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? ""), { timeout: 20_000 }).toContain("종료 전 글");
  expect(JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson)).not.toContain("종료 뒤");
});

// 이슈 256: 종료 5분 전의 조용한 안내. 나타나도 표와 「제출」은 움직이지 않고, 화면 읽기에는 한 번만 알린다.
for (const width of [null, 375]) {
  test(`종료 5분 전부터 남은 시간이 조용히 보이고 표와 제출은 움직이지 않으며, 지금 열기로 늘리면 사라진다${width ? `(폭 ${width})` : ""}`, async ({ page }, info) => {
    if (width) await page.setViewportSize({ width, height: 700 });
    const at = () => serverClockNow(info);
    const seed = await seedSheetCourse(1, YEAR);
    await giveClosedTimetable(seed.courseId, "assessment", at());
    await openTabForSeconds(seed.courseId, "assessment", 900, at());
    await loginStudent(page, seed.students[0].code, seed.courseId);
    await openTabForSeconds(seed.courseId, "assessment", 320, at()); // 열고 약 20초 뒤에 5분 전이 된다
    await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
    const where = async () => ({ submit: await page.getByRole("button", { name: "제출" }).boundingBox(), cell: await page.getByLabel(NAME_CELL, { exact: true }).boundingBox() });
    const notice = page.getByTestId("ending-soon");
    const spoken = page.getByTestId("ending-soon-status");
    await expect(page.getByLabel(NAME_CELL, { exact: true })).toBeEnabled();
    await expect(notice).toHaveCount(0);
    await expect(spoken).toHaveText("");
    const before = await where();

    await expect(notice).toContainText("남음", { timeout: 60_000 });
    await expect(spoken).toContainText("5분 이내");
    expect(await where()).toEqual(before);
    const [shown, heard] = [await notice.textContent(), await spoken.textContent()];
    await expect(notice).not.toHaveText(shown!); // 보이는 숫자는 줄어들고
    await expect(spoken).toHaveText(heard!); // 읽어 주는 문장은 그대로다
    await expect(page.getByTestId("closing-warning")).toHaveCount(0);

    await openTabForSeconds(seed.courseId, "assessment", 900, at()); // 교사가 지금 열기로 끝나는 시각을 늦춘다
    await expect(notice).toHaveCount(0, { timeout: 45_000 });
    await expect(spoken).toHaveText("");
    await openTabForSeconds(seed.courseId, "assessment", 50, at()); // 1분 안은 기존 경고가 맡는다
    await expect(page.getByTestId("closing-warning")).toBeVisible({ timeout: 45_000 });
    await expect(notice).toHaveCount(0);
  });
}

// 이슈 266: 1분 전 경고·마감 경고·닫힘 안내는 화면 아래에 겹쳐 떠서 표를 밀지 않고, 쓰던 칸과 화상 키보드 위를 지킨다. 화면은 online 신호에 곧바로 서버에 다시 묻는다(30초를 기다리지 않는다).
test("시간 안내가 나타나고 사라져도 표가 움직이지 않고, 쓰던 칸을 가리지 않는다", async ({ page }, info) => {
  const at = () => serverClockNow(info);
  const seed = await seedSheetCourse(1, YEAR);
  const db = createTestDb();
  const dueIn = (seconds: number) => db.sheetTemplate.update({ where: { id: seed.assessmentId }, data: { dueAt: new Date(at().getTime() + seconds * 1000) } });
  const ask = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
  const tabEndsIn = async (seconds: number) => {
    await openTabForSeconds(seed.courseId, "assessment", seconds, at());
    await ask();
  };
  try {
    await dueIn(10_800);
    await giveClosedTimetable(seed.courseId, "assessment", at());
    await openTabForSeconds(seed.courseId, "assessment", 900, at());
    await loginStudent(page, seed.students[0].code, seed.courseId);
    await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
    const name = page.getByLabel(NAME_CELL, { exact: true });
    await expect(name).toBeEnabled();
    const warning = page.getByTestId("closing-warning");
    const closed = page.getByTestId("closed-banner");

    for (const width of [1366, 1024, 768, 375]) {
      await page.setViewportSize({ width, height: 700 });
      const where = async () => (await name.boundingBox())!.y;
      const before = await where();
      const moved = async () => expect(await where(), `폭 ${width}`).toBe(before);

      await tabEndsIn(55);
      await expect(warning).toBeVisible();
      await moved();
      await dueIn(55);
      await ask();
      await expect(page.getByTestId("deadline-warning")).toBeVisible();
      await moved();
      await dueIn(10_800);
      await tabEndsIn(0);
      await expect(closed).toBeVisible();
      await moved();
      await tabEndsIn(900);
      await expect(closed).toHaveCount(0);
      await expect(warning).toHaveCount(0);
      await moved();
    }

    // 낮은 화면(화상 키보드를 대신한다): 맨 아래에서 쓰던 칸은 안내 위로 올라온다
    await page.setViewportSize({ width: 375, height: 480 });
    const second = page.getByLabel("2번째 행 이름", { exact: true });
    await second.evaluate((el) => {
      el.scrollIntoView({ block: "end" });
      (el as HTMLElement).focus({ preventScroll: true });
    });
    await tabEndsIn(55);
    await expect(warning).toBeVisible();
    await expect.poll(async () => (await warning.boundingBox())!.y - ((await second.boundingBox())!.y + (await second.boundingBox())!.height)).toBeGreaterThanOrEqual(0);

    // 보이는 영역이 줄면(키보드) 안내는 그 아랫변에 붙는다
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport!, "height", { configurable: true, get: () => 420 });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(async () => Math.round((await warning.boundingBox())!.y + (await warning.boundingBox())!.height)).toBeLessThanOrEqual(420);
    const noticesTop = async () => (await page.getByTestId("bottom-notices").boundingBox())!.y;
    const toEnd = () => page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const above = async (target: Locator) => {
      await expect.poll(async () => {
        const box = (await target.boundingBox())!;
        return (await noticesTop()) - (box.y + box.height);
      }).toBeGreaterThanOrEqual(0);
    };
    const check = page.getByLabel("2번째 행 확인", { exact: true });
    await page.evaluate(() => {
      delete (window.visualViewport as unknown as { height?: number }).height;
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });

    // 안내를 눌러도 밑에 숨은 것은 눌리지 않는다
    const tapNoticeOver = async (target: Locator) => {
      // 대상이 안내 가운데 밑에 깔리게 본문을 내리거나 화면을 올린다(시험만의 조작). 본문이 짧으면 안내도 함께 내려가니 맞을 때까지 되풀이한다
      await target.evaluate((el) => el.scrollIntoView({ inline: "center", block: "nearest" })); // 표의 가로 스크롤
      await page.evaluate(() => window.scrollTo(0, 0));
      const centre = async (element: Locator) => {
        const box = (await element.boundingBox())!;
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      await expect
        .poll(async () => {
          const delta = (await centre(warning)).y - (await centre(target)).y;
          await page.evaluate((by) => {
            const main = document.querySelector("main")!;
            if (by > 1) main.style.paddingTop = `${parseFloat(getComputedStyle(main).paddingTop) + by}px`;
            else if (by < -1) window.scrollBy(0, -by);
          }, delta);
          return Math.abs(delta);
        })
        .toBeLessThan(2);
      const { x } = await centre(target);
      expect(x).toBeLessThan(page.viewportSize()!.width);
      await page.mouse.click(x, (await centre(warning)).y);
    };
    await page.setViewportSize({ width: 1024, height: 560 });
    await tapNoticeOver(check);
    await expect(check).not.toBeChecked();

    // 날짜 칸은 iPad에서 눌러도 :focus-visible이 아니다. 아래가 안내에 가린 채 누르면 올라온다
    const day = page.getByLabel("1번째 행 날짜", { exact: true });
    await day.evaluate((el) => el.scrollIntoView({ inline: "center", block: "nearest" })); // 표의 가로 스크롤
    await page.evaluate(() => window.scrollTo(0, 0));
    await day.evaluate((el, top) => {
      const by = el.getBoundingClientRect().bottom - (top + 20);
      const main = document.querySelector("main")!;
      if (by < 0) main.style.paddingTop = `${parseFloat(getComputedStyle(main).paddingTop) - by}px`;
      else window.scrollBy(0, by);
    }, await noticesTop());
    const covered = (await day.boundingBox())!;
    expect(covered.y + covered.height - (await noticesTop())).toBeGreaterThan(10);
    await page.mouse.click(covered.x + 10, covered.y + 4);
    await expect(day).toBeFocused();
    await above(day);
    await day.evaluate((el) => (el as HTMLElement).blur());

    // 폭 375에서 긴 안내 둘이 함께 떠도 끝까지 내리면 마지막 행이 보인다
    await page.setViewportSize({ width: 375, height: 560 });
    await dueIn(55);
    await ask();
    await expect(page.getByTestId("deadline-warning")).toBeVisible();
    await toEnd();
    await above(check);

    // 「행 추가」: 키보드로 가면 안내 위로 올라오고, 안내를 눌러서는 행이 늘지 않는다
    await giveClosedTimetable(seed.courseId, "portfolio", at());
    await openTabForSeconds(seed.courseId, "portfolio", 900, at());
    await openGrid(page, seed.courseId, "portfolio", seed.portfolioId);
    const add = page.getByRole("button", { name: "행 추가" });
    const lines = page.locator("tbody tr");
    for (const count of [1, 2, 3, 4]) {
      await add.click();
      await expect(lines).toHaveCount(count);
    }
    // 번호·머리글을 누르면 표를 감싼 상자가 초점을 받는다. 그 상자가 안내에 걸려도 표는 움직이지 않는다
    await page.setViewportSize({ width: 1024, height: 340 });
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      document.querySelector("main")!.style.paddingTop = "60px"; // 상자의 아랫변이 안내 자리에 오게 본문을 내린다(시험만의 조작)
    });
    await page.getByRole("columnheader", { name: "번호" }).click();
    await expect(page.getByTestId("sheet-scroll")).toBeFocused();
    const firstCell = page.getByLabel("1번째 행 책 제목", { exact: true });
    const firstAt = (await firstCell.boundingBox())!.y;
    const scroller = (await page.getByTestId("sheet-scroll").boundingBox())!;
    await openTabForSeconds(seed.courseId, "portfolio", 55, at());
    await ask();
    await expect(warning).toBeVisible();
    expect(scroller.y + scroller.height).toBeGreaterThan(await noticesTop()); // 상자가 안내에 걸리는 상태다
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect((await firstCell.boundingBox())!.y).toBe(firstAt);

    // 안내 위로 조금만 보이는 「행 추가」도 한 번에 눌린다(누르는 순간 화면이 움직이지 않는다)
    await add.evaluate((el, top) => {
      const by = el.getBoundingClientRect().top - (top - 8);
      if (by < 0) document.querySelector("main")!.style.paddingTop = `${parseFloat(getComputedStyle(document.querySelector("main")!).paddingTop) - by}px`;
      else window.scrollBy(0, by);
    }, await noticesTop());
    const peek = (await add.boundingBox())!;
    expect((await noticesTop()) - peek.y).toBeGreaterThan(2);
    expect((await noticesTop()) - peek.y).toBeLessThan(14);
    await page.mouse.move(peek.x + peek.width / 2, peek.y + 3);
    await page.mouse.down(); // 손가락처럼 잠깐 누른다: 누르는 사이에 화면이 움직이면 눌림이 사라진다
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await page.mouse.up();
    await expect(lines).toHaveCount(5);
    await page.evaluate(() => (document.querySelector("main")!.style.paddingTop = ""));

    // 화상 키보드가 올라와도 끝까지 내리면 「행 추가」를 안내 위로 올릴 수 있다
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport!, "height", { configurable: true, get: () => 420 });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(async () => Math.round((await warning.boundingBox())!.y + (await warning.boundingBox())!.height)).toBe(420);
    await toEnd();
    await above(add);
    await page.evaluate(() => {
      delete (window.visualViewport as unknown as { height?: number }).height;
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await page.setViewportSize({ width: 375, height: 560 });
    await add.evaluate((el) => {
      (document.activeElement as HTMLElement | null)?.blur();
      el.scrollIntoView({ block: "end" });
      (el as HTMLElement).focus({ preventScroll: true });
    });
    // 키보드로 오간다(:focus-visible). WebKit은 버튼까지 가려면 Alt를 함께 누른다
    const tab = info.project.name.startsWith("ipad") ? "Alt+Tab" : "Tab";
    await page.keyboard.press(`Shift+${tab}`);
    await page.keyboard.press(tab);
    await expect(add).toBeFocused();
    await above(add);
    await add.evaluate((el) => (el as HTMLElement).blur());
    await tapNoticeOver(add);
    await expect(lines).toHaveCount(5);
  } finally {
    await db.$disconnect();
  }
});

test("종료 시각이 지나면 새로 고치지 않아도 메뉴에 자물쇠가 생긴다", async ({ page }, info) => {
  const at = () => serverClockNow(info);
  const seed = await seedSheetCourse(1, YEAR);
  await giveClosedTimetable(seed.courseId, "assessment", at());
  await openTabForSeconds(seed.courseId, "assessment", 300, at());
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(page.getByTestId("access-assessment")).toHaveAttribute("data-open", "true");
  await openTabForSeconds(seed.courseId, "assessment", 20, at());
  await page.reload();
  const lock = page.getByRole("navigation", { name: "주 메뉴" }).getByTestId("tab-lock");
  await expect(page.getByTestId("access-assessment")).toHaveAttribute("data-open", "true");
  await expect(lock).toHaveCount(0);
  await expect(lock).toHaveCount(1, { timeout: 40_000 });
});

test("60분 안에 닫히는 열린 탭에는 남은 분이 보이고, 폭 375에서는 숨는다", async ({ page }, info) => {
  const at = () => serverClockNow(info);
  const seed = await seedSheetCourse(1, YEAR);
  await giveClosedTimetable(seed.courseId, "assessment", at());
  await openTabForSeconds(seed.courseId, "assessment", 2 * 3600, at());
  await loginStudent(page, seed.students[0].code, seed.courseId);
  const link = page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "수행평가", exact: true });
  const left = page.getByTestId("tab-time-left");
  await expect(page.getByTestId("access-assessment")).toHaveAttribute("data-open", "true");
  await expect(left).toHaveCount(0); // 두 시간 남았다

  await openTabForSeconds(seed.courseId, "assessment", 32 * 60 - 20, at());
  await page.reload();
  await expect(left).toHaveText("32분"); // 올림
  await expect(link.getByTestId("tab-time-left")).toBeVisible();
  await expect(link).toHaveAccessibleName("수행평가"); // 링크 이름은 바뀌지 않는다
  await page.setViewportSize({ width: 375, height: 700 });
  await expect(left).toBeHidden();
});
