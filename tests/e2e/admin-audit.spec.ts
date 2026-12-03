import { expect, test } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, postFromIp, workerClientIp } from "./support/admin";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 감사 기록 화면 E2E (이슈 #147, ADR 0023): 탭별 범위, owner의 학교 전체 탭에 student.login.locked.

test.describe.configure({ timeout: 150_000 });

const tab = (page: import("@playwright/test").Page, name: string) => page.getByRole("tab", { name, exact: true });

// 틀린 형식의 코드는 해시 없이 곧바로 실패로 세어진다(ADR 0012). IP 한도(200회)까지 채워 student.login.locked를 남긴다.
async function lockIp(baseURL: string, ip: string): Promise<void> {
  for (let sent = 0; sent < 200; sent += 20) {
    await Promise.all(Array.from({ length: 20 }, () => postFromIp(baseURL, "/api/auth/student", { code: "0000" }, ip)));
  }
}

test("owner는 학교 전체 탭에서 로그인 잠금 기록을 보고, 일반 교사는 그 탭이 없다", async ({ page, browser, baseURL }, testInfo) => {
  const owner = await createTeacherAccount("active", "owner");
  const other = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(2091);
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
  await lockIp(baseURL!, workerClientIp(testInfo, 201));

  await loginAsTeacher(page, owner);
  await page.locator("#app-sidebar").getByRole("link", { name: "감사 기록", exact: true }).click();
  await page.waitForURL(/\/admin\/audit$/);
  await expect(page.getByRole("heading", { name: "감사 기록", level: 1 })).toBeVisible();

  // 내 강좌: 내 강좌 기록만, 남의 강좌 기록은 없다
  const rows = page.getByTestId("audit-row");
  await expect(rows.filter({ hasText: "e2e.own_course" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "e2e.other_course" })).toHaveCount(0);

  // 학교 전체(owner만): 강좌 없는 시스템 기록
  await tab(page, "학교 전체").click();
  await expect(rows.filter({ hasText: "student.login.locked" }).first()).toBeVisible();
  await expect(rows.filter({ hasText: "e2e.own_course" })).toHaveCount(0);
  await page.getByLabel("행위 (앞부분)").fill("student.login");
  await page.getByRole("button", { name: "조회" }).click();
  await expect(rows.first()).toContainText("student.login.locked");
  await expect(rows.first()).toContainText("시스템");

  // 내 계정: 방금 한 로그인
  await tab(page, "내 계정").click();
  await expect(rows.filter({ hasText: "teacher.login" }).first()).toBeVisible();

  // 일반 교사: 학교 전체 탭이 없고 API도 403
  const guest = await browser.newContext({ baseURL: baseURL!, ignoreHTTPSErrors: true, ...testInfo.project.use });
  const guestPage = await guest.newPage();
  await loginAsTeacher(guestPage, other);
  await guestPage.goto("/admin/audit");
  await expect(tab(guestPage, "내 강좌")).toBeVisible();
  await expect(tab(guestPage, "학교 전체")).toHaveCount(0);
  await expect(guestPage.getByTestId("audit-row").filter({ hasText: "e2e.other_course" })).toHaveCount(1);
  await expect(guestPage.getByTestId("audit-row").filter({ hasText: "e2e.own_course" })).toHaveCount(0);
  const status = await guestPage.evaluate(async () => (await fetch("/api/admin/audit?scope=system")).status);
  expect(status).toBe(403);
  await guest.close();
});
