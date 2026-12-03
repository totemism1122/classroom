import { expect, test } from "@playwright/test";
import { loginStudent, seedSheetCourse } from "./support/sheets";

// ADR 0025 4절: 기본 앱(ipad·chromebook 프로젝트가 보는 앱)에는 시험 시계가 없다. 셸에 시계 변수가 남아 있어도 하네스가 상속분에서 지워 기본 앱은 실제 시각을 쓴다.
// 서버가 지금을 어떻게 아는지는 학생 GET access 응답의 now로 본다.

test("기본 앱의 서버 시각은 실제 시각이다", async ({ page }) => {
  const seed = await seedSheetCourse(1, 2097);
  await loginStudent(page, seed.students[0].code, seed.courseId);
  const res = await page.request.get(`/api/courses/${seed.courseId}/access`);
  expect(res.status()).toBe(200);
  const serverNow = Date.parse(((await res.json()) as { now: string }).now);
  expect(Math.abs(serverNow - Date.now())).toBeLessThan(60_000);
});
