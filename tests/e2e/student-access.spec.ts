import { expect, test } from "@playwright/test";
import { ASSESSMENT_TITLE, PORTFOLIO_TITLE, closeTabToday, giveClosedTimetable, loginStudent, openGrid, openTabForSeconds, pendingDump, pendingKeys, readEntry, reopenTabToday, saveState, seedSheetCourse } from "./support/sheets";

// 이슈 145: 학생 화면의 시간 외 안내·종료 1분 전 경고·종료 순간의 입력 보존·다시 열림. iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
// 서버 시계는 바꾸지 않는다: 닫힌 시간표(내일 요일 구간)에 manual_opens 끝 시각을 초 단위로 넣어 종료 경계를 정확히 만든다. 화면은 서버의 GET access 응답으로만 시간을 안다.
// 다른 spec과 학년도가 겹치지 않게 2097을 쓴다(이슈 #161).

test.describe.configure({ timeout: 240_000 });

const YEAR = 2097;
const NAME_CELL = "1번째 행 이름";

test("종료 1분 전에 경고가 나오고, 종료 순간의 입력은 서버나 이 기기에 남으며, 다시 열리면 이어서 저장된다", async ({ page }) => {
  const seed = await seedSheetCourse(1, YEAR);
  const student = seed.students[0];
  await giveClosedTimetable(seed.courseId, "assessment");
  await openTabForSeconds(seed.courseId, "assessment", 120); // 120초 뒤 닫힌다: 로그인·화면 준비 뒤 약 1분 안쪽에 경고가 나온다
  await loginStudent(page, student.code, seed.courseId);
  await expect(page.getByTestId("access-assessment")).toHaveAttribute("data-open", "true"); // 강좌 홈의 수업 시간 안내
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  const warning = page.getByTestId("closing-warning");
  await expect(warning).toBeVisible({ timeout: 90_000 });
  await expect(warning).toContainText("수행평가 시간이");
  await expect(warning).toContainText("뒤에 끝납니다");

  // 경고 중에도 쓸 수 있고 저장된다
  await page.getByLabel(NAME_CELL, { exact: true }).fill("종료 전에 쓴 값");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });

  // 종료 몇 초 전에 입력해 둔다(자동 저장 디바운스 2초가 종료와 겹친다)
  await expect.poll(async () => Number(((await page.getByTestId("closing-remaining").textContent()) ?? "99").replace(/\D/g, "")), { timeout: 90_000 }).toBeLessThanOrEqual(4);
  await page.getByLabel(NAME_CELL, { exact: true }).fill("종료 순간 입력");

  // 종료: 안내가 나오고 입력은 닫히지만 쓰던 값은 화면에 그대로 있다
  await expect(page.getByTestId("closed-banner")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toBeDisabled();
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toHaveValue("종료 순간 입력");
  await expect(page.getByRole("button", { name: "제출" })).toBeDisabled();
  // 마지막 입력은 서버에 저장됐거나(종료 전에 끝남) 이 기기에 보관돼 있다(서버가 423으로 막은 경우)
  await expect
    .poll(async () => `${JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? "")}${(await pendingKeys(page)).length > 0 ? await pendingDump(page) : ""}`, { timeout: 20_000 })
    .toContain("종료 순간 입력");

  // 다시 열리면(교사가 지금 열기) 입력이 열리고 이어서 저장된다
  await openTabForSeconds(seed.courseId, "assessment", 300);
  await expect(page.getByTestId("closed-banner")).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toBeEnabled();
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 30_000 });
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? ""), { timeout: 20_000 }).toContain("종료 순간 입력");
  await page.getByLabel(NAME_CELL, { exact: true }).fill("다시 열린 뒤 이어서");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? ""), { timeout: 20_000 }).toContain("다시 열린 뒤 이어서");
});

test("화면이 아직 열려 있다고 믿는 사이 서버가 닫혔으면(423) 입력은 이 기기에 남고, 열린 뒤 다시 시도하면 저장된다", async ({ page }) => {
  const seed = await seedSheetCourse(1, YEAR);
  const student = seed.students[0];
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await closeTabToday(seed.courseId, "assessment"); // 화면은 30초마다 묻는다: 그 전에 서버가 먼저 닫았다

  await page.getByLabel(NAME_CELL, { exact: true }).fill("닫힌 뒤에 쓴 값");
  await page.getByLabel(NAME_CELL, { exact: true }).blur();
  await expect(saveState(page)).toHaveAttribute("data-state", "closed", { timeout: 20_000 });
  await expect(page.getByLabel(NAME_CELL, { exact: true })).toHaveValue("닫힌 뒤에 쓴 값");
  await expect.poll(async () => (await pendingKeys(page)).length).toBeGreaterThan(0);
  expect(await readEntry(seed.assessmentId, student.id)).toBeNull(); // 서버에는 없다

  await reopenTabToday(seed.courseId, "assessment");
  await page.getByRole("button", { name: "다시 시도" }).click();
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? ""), { timeout: 20_000 }).toContain("닫힌 뒤에 쓴 값");
});

test("수행평가가 시간 밖이면 안내에 다음 열림이 보이고, 열리면 화면이 저절로 목록으로 바뀐다. 포트폴리오는 읽을 수 있고 쓰기만 닫힌다", async ({ page }) => {
  const seed = await seedSheetCourse(1, YEAR);
  await giveClosedTimetable(seed.courseId, "assessment");
  await giveClosedTimetable(seed.courseId, "portfolio");
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(page.getByTestId("access-assessment")).toHaveAttribute("data-open", "false");
  await expect(page.getByTestId("access-assessment")).toContainText("다음 열림");
  await expect(page.getByTestId("access-materials")).toHaveAttribute("data-open", "true"); // 시간표 없는 탭은 열림

  await page.goto(`/courses/${seed.courseId}/assessment`);
  await expect(page.getByTestId("closed-tab-notice")).toContainText("수행평가");
  await expect(page.getByTestId("closed-tab-opens-at")).toContainText("다음에 열리는 시각");
  await expect(page.getByText(ASSESSMENT_TITLE)).toHaveCount(0);

  await openTabForSeconds(seed.courseId, "assessment", 300); // 교사가 지금 열기
  await expect(page.getByTestId("sheet-item")).toContainText(ASSESSMENT_TITLE, { timeout: 45_000 });
  await expect(page.getByTestId("closed-tab-notice")).toHaveCount(0);

  // 포트폴리오: 표는 읽을 수 있고 입력만 닫혀 있다
  await page.goto(`/courses/${seed.courseId}/portfolio/${seed.portfolioId}`);
  await expect(page.getByRole("heading", { name: PORTFOLIO_TITLE })).toBeVisible(); // 읽기는 열려 있다
  await expect(page.getByTestId("closed-banner")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "행 추가" })).toBeDisabled();
});

test("긴 글 창을 연 채로 종료되면 더 써지지 않고, 다시 열려도 종료 뒤에 쓰려던 글은 서버로 가지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse(1, YEAR);
  const student = seed.students[0];
  await giveClosedTimetable(seed.courseId, "assessment");
  await openTabForSeconds(seed.courseId, "assessment", 75);
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  await page.getByRole("button", { name: /1번째 행 소감/ }).click();
  const area = page.getByRole("dialog").getByRole("textbox");
  await area.fill("종료 전 글");
  await expect(page.getByTestId("closed-banner")).toBeVisible({ timeout: 90_000 });
  await expect(area).toHaveAttribute("readonly", "");
  await area.pressSequentially("종료 뒤 글", { delay: 20 });
  await expect(area).toHaveValue("종료 전 글");

  await openTabForSeconds(seed.courseId, "assessment", 300); // 다시 열림
  await expect(page.getByTestId("closed-banner")).toHaveCount(0, { timeout: 60_000 });
  await expect(area).not.toHaveAttribute("readonly", "");
  await page.getByRole("dialog").getByRole("button", { name: "완료" }).click();
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 30_000 });
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? ""), { timeout: 20_000 }).toContain("종료 전 글");
  expect(JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson)).not.toContain("종료 뒤");
});
