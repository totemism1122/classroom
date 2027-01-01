import { expect, test, type TestInfo } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, postFromIp, mainNav } from "./support/admin";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { hydrated } from "./support/sheets";

// 감사 기록 화면 E2E (이슈 #147, ADR 0023): 탭별 범위, owner의 학교 전체 탭에 student.login.locked.

test.describe.configure({ timeout: 150_000 });

const tab = (page: import("@playwright/test").Page, name: string) => page.getByRole("tab", { name, exact: true });

// 틀린 형식의 코드는 해시 없이 곧바로 실패로 세어진다(ADR 0012). IP 한도(200회)까지 채워 student.login.locked를 남긴다.
async function lockIp(baseURL: string, ip: string): Promise<void> {
  for (let sent = 0; sent < 200; sent += 20) {
    await Promise.all(Array.from({ length: 20 }, () => postFromIp(baseURL, "/api/auth/student", { code: "0000" }, ip)));
  }
}

// 잠긴 IP는 15분 동안 새 잠금 기록을 남기지 않으므로, 실행(프로젝트·재시도·repeatEach)마다 다른 IP를 잠근다.
// 셋째 옥텟 128부터는 workerClientIp(셋째 옥텟 = 워커 번호)와 겹치지 않는다.
function freshLockIp(testInfo: TestInfo): string {
  const { projects } = testInfo.config;
  const project = projects.findIndex((p) => p.name === testInfo.project.name);
  return `198.19.${128 + testInfo.retry * projects.length + project}.${1 + testInfo.repeatEachIndex}`;
}

test("owner는 학교 전체 탭에서 로그인 잠금 기록을 보고, 일반 교사는 그 탭이 없다", async ({ page, browser, baseURL }, testInfo) => {
  const owner = await createTeacherAccount("active", "owner");
  const other = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(2083);
  const mine = await createCourseFor(owner.id, yearId);
  const theirs = await createCourseFor(other.id, yearId);
  const db = createTestDb();
  try {
    await db.auditLog.createMany({
      data: [
        { actorType: "teacher", actorId: owner.id, courseId: mine.id, action: "e2e.own_course" },
        { actorType: "teacher", actorId: other.id, courseId: theirs.id, action: "e2e.other_course" },
      ],
    });
  } finally {
    await db.$disconnect();
  }
  await lockIp(baseURL!, freshLockIp(testInfo));

  await loginAsTeacher(page, owner);
  await mainNav(page).getByRole("link", { name: "감사 기록", exact: true }).click();
  await page.waitForURL(/\/admin\/audit$/);
  await expect(page.getByRole("heading", { name: "감사 기록", level: 1 })).toBeVisible();

  // 내 강좌: 내 강좌 기록만, 남의 강좌 기록은 없다
  const rows = page.getByTestId("audit-row");
  await expect(rows.filter({ hasText: "e2e.own_course" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "e2e.other_course" })).toHaveCount(0);

  // 학교 전체(owner만): 강좌 없는 시스템 기록
  await tab(page, "학교 전체").click();
  await expect(rows.filter({ hasText: "학생 로그인 잠김" }).first()).toBeVisible();
  await expect(rows.filter({ hasText: "e2e.own_course" })).toHaveCount(0);
  // 거르기는 한국어 목록에서 고른다(값은 앞부분 일치 그대로, 이슈 233)
  const action = page.getByLabel("행위");
  await action.selectOption({ label: "학생 로그인 잠김" });
  await page.getByRole("button", { name: "조회" }).click();
  await expect(rows.first()).toContainText("학생 로그인 잠김");
  await expect(rows.first()).toContainText("시스템");

  // 내 계정: 방금 한 로그인
  await tab(page, "내 계정").click();
  await expect(rows.filter({ hasText: "교사 로그인" }).first()).toBeVisible();
  await action.selectOption({ label: "교사 계정 전체" });
  await page.getByRole("button", { name: "조회" }).click();
  await expect(rows.first()).toContainText("교사 로그인");

  // 일반 교사: 학교 전체 탭이 없고 API도 403
  const guest = await browser.newContext({ baseURL: baseURL!, ignoreHTTPSErrors: true, ...testInfo.project.use });
  const guestPage = await guest.newPage();
  await loginAsTeacher(guestPage, other);
  await guestPage.goto("/admin/audit");
  await expect(tab(guestPage, "내 강좌")).toBeVisible();
  await expect(tab(guestPage, "학교 전체")).toHaveCount(0);
  // 일반 교사의 목록에는 관리 교사만 보는 행위가 없다. 표에 없는 행위는 원문으로 보인다(위 e2e.other_course).
  await tab(guestPage, "내 계정").click();
  await expect(guestPage.getByLabel("행위").locator("option")).toHaveText(["모든 행위", "교사 계정 전체", "교사 로그인", "비밀번호 바꾸기"]);
  await tab(guestPage, "내 강좌").click();
  await expect(guestPage.getByTestId("audit-row").filter({ hasText: "e2e.other_course" })).toHaveCount(1);
  await expect(guestPage.getByTestId("audit-row").filter({ hasText: "e2e.own_course" })).toHaveCount(0);
  const status = await guestPage.evaluate(async () => (await fetch("/api/admin/audit?scope=system")).status);
  expect(status).toBe(403);
  await guest.close();
});

test("'더 보기'가 실패해도 다시 누를 수 있고, 범위 탭은 화살표 키로 옮긴다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(2083), { classNo: 3 });
  const db = createTestDb();
  try {
    await db.auditLog.createMany({ data: Array.from({ length: 60 }, () => ({ actorType: "teacher" as const, actorId: teacher.id, courseId: course.id, action: "e2e.more" })) });
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  await page.goto("/admin/audit");
  await hydrated(page);
  const rows = page.getByTestId("audit-row").filter({ hasText: "e2e.more" });
  await expect(page.getByTestId("audit-row")).toHaveCount(50);

  await page.route(/\/api\/admin\/audit\?.*cursor=/, (route) => route.fulfill({ status: 500, json: { error: { code: "internal", message: "시험 실패" } } }));
  const more = page.getByRole("button", { name: "더 보기" });
  await more.click();
  await expect(page.getByText("시험 실패")).toBeVisible();
  await expect(page.getByTestId("audit-row")).toHaveCount(50);
  await page.unroute(/\/api\/admin\/audit\?.*cursor=/);
  await more.click();
  await expect(rows).toHaveCount(60);
  await expect(page.getByText("시험 실패")).toHaveCount(0);

  // 탭 접근성: 패널과 연결되고, 고른 탭만 Tab 순서에 있으며, 화살표·Home·End로 옮긴다
  const panel = page.getByRole("tabpanel");
  await expect(tab(page, "내 강좌")).toHaveAttribute("aria-controls", (await panel.getAttribute("id"))!);
  await expect(page.getByRole("tabpanel", { name: "내 강좌" })).toBeVisible();
  await expect(tab(page, "내 계정")).toHaveAttribute("tabindex", "-1");
  await tab(page, "내 강좌").focus();
  // 조합키가 눌린 화살표는 브라우저 몫이다(Alt+←는 '뒤로')
  for (const key of ["Alt+ArrowRight", "Control+ArrowRight", "Meta+ArrowRight", "Shift+ArrowRight"]) {
    await page.keyboard.press(key);
    await expect(tab(page, "내 강좌"), key).toHaveAttribute("aria-selected", "true");
    await expect(tab(page, "내 강좌"), key).toBeFocused();
  }
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "내 계정")).toBeFocused();
  await expect(tab(page, "내 계정")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel", { name: "내 계정" })).toBeVisible();
  await page.keyboard.press("ArrowRight"); // 끝에서 처음으로
  await expect(tab(page, "내 강좌")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tab(page, "내 계정")).toBeFocused();
  await page.keyboard.press("Home");
  await expect(tab(page, "내 강좌")).toBeFocused();
  await page.keyboard.press("End");
  await expect(tab(page, "내 계정")).toBeFocused();
});
