import { expect, test, type Page } from "@playwright/test";
import { seoulParts } from "@/lib/time";
import { loginAsTeacher, newGuestContext } from "./support/admin";
import { exclusiveClock, serverClockNow, setServerClock } from "./support/clock";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { ASSESSMENT_TITLE, loginStudent, seedSheetCourse } from "./support/sheets";

// 이슈 145: 교사 시간표 화면(탭별 요일·시간대, 날짜 예외, 지금 열기, 읽기 전용 학년도)과 저장 → 학생 화면 닫힘·열림. iPad·크롬북 둘 다.
// 다른 spec과 학년도가 겹치지 않게 시간표 화면은 2096, 읽기 전용은 2095, 학생 연동은 2097(student-access.spec과 같은 값, 강좌는 시험마다 새로)을 쓴다(이슈 #161).

test.describe.configure({ timeout: 180_000 });
exclusiveClock(test); // 서버 시계는 시험 시계(ADR 0025)다. 프로젝트마다 하나라 이 프로젝트의 다른 spec 파일과 번갈아 쓴다

// 월요일 한낮으로 고정한다: "내일 요일"·"오늘 요일 종일" 시험이 자정 근처 실행 시각과 요일에 기대지 않는다.
test.beforeEach(async ({}, info) => setServerClock(info, { at: "2027-04-12T10:00:00+09:00" }));

const section = (page: Page, label: string) => page.getByTestId(`tab-${label}`);

/** 한 탭의 시간표를 "요일 시작~끝" 구간 하나로 바꿔 저장한다. */
async function saveSingleWindow(page: Page, tab: string, tabLabel: string, weekday: number, start: string, end: string) {
  const box = section(page, tab);
  while ((await box.getByRole("button", { name: /번째 구간 삭제$/ }).count()) > 0) await box.getByRole("button", { name: /번째 구간 삭제$/ }).first().click();
  await box.getByRole("button", { name: `${tabLabel} 구간 추가` }).click();
  await box.getByLabel(`${tabLabel} 1번째 구간 요일`).selectOption(String(weekday));
  await box.getByLabel(`${tabLabel} 1번째 구간 시작`).fill(start);
  await box.getByLabel(`${tabLabel} 1번째 구간 끝`).fill(end);
  await box.getByRole("button", { name: `${tabLabel} 시간표 저장` }).click();
  await expect(page.getByTestId("panel-message")).toContainText(`${tabLabel} 시간표를 저장했습니다`);
}

test("시간표를 저장하면 학생 수행평가 화면이 닫히고, 오늘 종일로 바꾸면 열린다. 지금 열기와 날짜 예외도 반영된다", async ({ page, browser, baseURL }, testInfo) => {
  const seed = await seedSheetCourse(1, 2097);
  await loginAsTeacher(page, seed.teacher);
  await page.goto(`/admin/courses/${seed.courseId}/access`);
  await expect(page.getByRole("heading", { name: /시간표$/, level: 1 })).toBeVisible();
  await expect(page.getByTestId("status-assessment")).toHaveAttribute("data-open", "true"); // 시간표가 없으면 항상 열림

  // 학생은 다른 기기에서 본다
  const student = await newGuestContext(browser, baseURL!, testInfo);
  const studentPage = await student.newPage();
  await loginStudent(studentPage, seed.students[0].code, seed.courseId);
  await studentPage.goto(`/courses/${seed.courseId}/assessment`);
  await expect(studentPage.getByTestId("sheet-item")).toContainText(ASSESSMENT_TITLE);

  // 내일 요일에만 여는 시간표 → 지금은 닫힘
  const tomorrow = (seoulParts(serverClockNow(testInfo)).weekday + 1) % 7;
  await saveSingleWindow(page, "assessment", "수행평가", tomorrow, "09:00", "10:00");
  await expect(page.getByTestId("status-assessment")).toHaveAttribute("data-open", "false");
  await expect(page.getByTestId("status-assessment")).toContainText("열리는 시각");
  await studentPage.reload();
  await expect(studentPage.getByTestId("closed-tab-notice")).toBeVisible();

  // 오늘 요일 종일(00:00~23:59) → 열림. 학생 화면은 저절로 목록으로 돌아온다
  await saveSingleWindow(page, "assessment", "수행평가", seoulParts(serverClockNow(testInfo)).weekday, "00:00", "23:59");
  await expect(page.getByTestId("status-assessment")).toHaveAttribute("data-open", "true");
  await expect(studentPage.getByTestId("sheet-item")).toContainText(ASSESSMENT_TITLE, { timeout: 45_000 });

  // 날짜 예외: 오늘 하루 닫음 → 학생 화면 닫힘, 지우면 다시 열림
  await page.getByLabel("날짜", { exact: true }).fill(seoulParts(serverClockNow(testInfo)).date);
  await page.getByRole("button", { name: "예외 추가" }).click();
  await expect(page.getByTestId("override-item")).toHaveCount(1);
  await expect(page.getByTestId("status-portfolio")).toHaveAttribute("data-open", "true"); // 예외는 고른 탭(수행평가)에만
  await expect(page.getByTestId("status-assessment")).toHaveAttribute("data-open", "false");
  await studentPage.reload();
  await expect(studentPage.getByTestId("closed-tab-notice")).toBeVisible();

  // 지금 열기가 날짜 예외보다 앞선다
  await page.getByRole("button", { name: "수행평가 지금 열기" }).click();
  await expect(page.getByTestId("manual-assessment")).toContainText("수동 열기 중");
  await expect(page.getByTestId("status-assessment")).toHaveAttribute("data-open", "true");
  await studentPage.reload();
  await expect(studentPage.getByTestId("sheet-item")).toContainText(ASSESSMENT_TITLE);
  await page.getByRole("button", { name: "수행평가 수동 열기 끝내기" }).click();
  await expect(page.getByTestId("manual-assessment")).toHaveCount(0);
  await expect(page.getByTestId("status-assessment")).toHaveAttribute("data-open", "false");
  await page.getByRole("button", { name: /날짜 예외 삭제$/ }).click();
  await expect(page.getByTestId("override-item")).toHaveCount(0);
  await expect(page.getByTestId("status-assessment")).toHaveAttribute("data-open", "true");

  // 시간표를 지우면(저장 시 빈 목록) 항상 열림
  await section(page, "assessment").getByRole("button", { name: /번째 구간 삭제$/ }).first().click();
  await section(page, "assessment").getByRole("button", { name: "수행평가 시간표 저장" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("수행평가 시간표를 저장했습니다");
  await expect(section(page, "assessment")).toContainText("시간표 없음");
  await student.close();
});

test("저장하지 않은 변경은 이탈 경고를 걸고, 잘못된 구간은 서버 문구를 보인다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(2096));
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/access`);
  const box = section(page, "portfolio");
  await box.getByRole("button", { name: "포트폴리오 구간 추가" }).click();
  await expect(box).toContainText("저장하지 않은 변경이 있습니다");
  const guarded = await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(guarded).toBe(true);
  await box.getByLabel("포트폴리오 1번째 구간 시작").fill("11:00");
  await box.getByLabel("포트폴리오 1번째 구간 끝").fill("10:00");
  await box.getByRole("button", { name: "포트폴리오 시간표 저장" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("시작이 끝보다 빨라야 합니다");
  await expect(box.getByRole("button", { name: "포트폴리오 시간표 저장" })).toBeEnabled(); // 고쳐서 다시 저장할 수 있다
});

test("읽기 전용 학년도는 시간표를 바꿀 수 없다고 안내하고, 다른 교사 강좌는 403 화면이다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const other = await createTeacherAccount("active");
  const readOnlyCourse = await createCourseFor(teacher.id, await ensureSchoolYear(2095, true));
  const writable = await createCourseFor(other.id, await ensureSchoolYear(2096));
  await loginAsTeacher(page, teacher);

  await page.goto(`/admin/courses/${readOnlyCourse.id}/access`);
  await expect(page.getByTestId("read-only-notice")).toBeVisible();
  await expect(page.getByRole("button", { name: "수행평가 지금 열기" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "수행평가 구간 추가" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "예외 추가" })).toBeDisabled();

  await page.goto(`/admin/courses/${writable.id}/access`);
  await expect(page.getByRole("heading", { name: "접근 권한이 없습니다" })).toBeVisible();
});
