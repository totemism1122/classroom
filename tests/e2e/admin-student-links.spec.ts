import { expect, test } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { createTestDb } from "../db/helpers";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 두 과목 학생 묶기(ADR 0038, 이슈 297). iPad 1024×768과 크롬북 1366×768 모두에서 돈다.

const YEAR = 2093;

/** 이름을 정해 학생을 넣는다(로그인하지 않으므로 코드 해시는 자리만 채운다). */
async function addNamed(courseId: string, rows: [number, string][]) {
  const db = createTestDb();
  try {
    await db.student.createMany({ data: rows.map(([number, name]) => ({ courseId, number, name, codeHash: `e2e-link-${crypto.randomUUID()}`, codeIssuedAt: new Date() })) });
  } finally {
    await db.$disconnect();
  }
}

test("이름이 같은 후보를 골라 확인창을 거쳐 묶고 푼다. 동명이인은 표시하고 저절로 묶지 않는다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(YEAR);
  const mark = crypto.randomUUID().slice(0, 6);
  const math = await createCourseFor(teacher.id, yearId, { subject: `수학${mark}`, classNo: 1 });
  const science = await createCourseFor(teacher.id, yearId, { subject: `과학${mark}`, classNo: 1 });
  await addNamed(math.id, [[11, "한두리"], [12, "동명"], [13, "동명"]]);
  await addNamed(science.id, [[11, "한두리"], [13, "동명"]]);
  await loginAsTeacher(page, teacher);

  await page.goto("/admin/courses");
  await page.getByRole("link", { name: "두 과목 학생 묶기" }).click();
  await expect(page.getByRole("heading", { name: "두 과목 학생 묶기", level: 1 })).toBeVisible();
  const plain = page.getByRole("group", { name: "한두리" });
  const homonym = page.getByRole("group", { name: /동명 동명이인 있음/ });
  await expect(homonym).toBeVisible();
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(page.getByTestId("link-list").getByRole("listitem")).toHaveCount(0);

  await page.getByRole("button", { name: "학년·반·번호까지 같은 후보 모두 선택" }).click();
  await expect(plain.getByRole("checkbox", { checked: true })).toHaveCount(2);
  await expect(homonym.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await page.getByRole("button", { name: "선택한 1묶음 묶기" }).click();
  const dialog = page.getByRole("dialog", { name: "묶기 전에 확인해 주세요" });
  await expect(dialog).toContainText("잘못 묶으면 다른 학생의 표와 AI에 들어가");
  await dialog.getByRole("button", { name: "묶기", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("1묶음을 묶었습니다.");
  await expect(plain).toHaveCount(0);
  await expect(page.getByTestId("link-list").getByRole("listitem")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "묶은 학생 1명" })).toBeVisible();

  // 코드 재발급: 묶인 과목을 보이고 함께 재발급을 고르면 두 과목의 쪽지가 나온다
  await page.goto(`/admin/courses/${math.id}/students`);
  await page.getByRole("button", { name: "11번 재발급" }).click();
  const reissue = page.getByRole("dialog", { name: "11번 코드를 재발급할까요?" });
  await expect(reissue).toContainText(`과학${mark}`);
  await reissue.getByRole("checkbox", { name: "묶인 과목의 코드도 함께 다시 발급" }).check();
  await reissue.getByRole("button", { name: "재발급" }).click();
  await expect(page.getByTestId("code-slip")).toHaveCount(2);
  await expect(page.getByTestId("code-slip").filter({ hasText: `과학${mark}` })).toHaveCount(1);
  page.on("dialog", (dialog) => void dialog.accept()); // 코드를 두고 떠날 때의 확인
  await page.goto("/admin/courses/links");

  await page.getByRole("button", { name: /묶음 풀기$/ }).click();
  await page.getByRole("dialog", { name: "묶음을 풀까요?" }).getByRole("button", { name: "풀기" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("묶음을 풀었습니다.");
  await expect(page.getByTestId("link-list").getByRole("listitem")).toHaveCount(0);
  await expect(plain).toBeVisible();
});
