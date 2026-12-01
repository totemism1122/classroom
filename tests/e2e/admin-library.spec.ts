import { expect, test, type Locator } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { createCourseFor, createTeacherAccount, createUnitFor, ensureSchoolYear } from "./support/fixtures";

// 공유 라이브러리 화면 E2E (이슈 #55, ADR 0014). iPad 1024×768과 크롬북 1366×768 모두에서 돈다.
// 교사 2가 교사 1의 소단원을 라이브러리에서 미리보고 내 강좌로 복사한 뒤, 내 강좌 화면에서 비공개 문항으로 본다. 원본은 교사 1의 강좌에 그대로 있고 교사 2는 그 강좌 화면을 열 수 없다.

test.describe.configure({ timeout: 120_000 });

const YEAR = 2088; // 다른 spec이 쓰는 학년도(2089 읽기 전용, 2090~2094)와 겹치지 않는 값

/** 터치 영역 44px 이상(디자인 토큰 touch) */
async function expectTouch(locator: Locator): Promise<void> {
  const box = (await locator.boundingBox())!;
  expect(box.height, await locator.innerText().catch(() => "")).toBeGreaterThanOrEqual(44);
}

test("교사 2가 교사 1의 소단원을 읽고 내 강좌로 복사해 비공개 문항으로 본다", async ({ page }) => {
  const teacher1 = await createTeacherAccount("active");
  const teacher2 = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(YEAR);
  const course1 = await createCourseFor(teacher1.id, yearId);
  const course2 = await createCourseFor(teacher2.id, yearId);
  const unit = await createUnitFor(course1.id);
  const db = createTestDb();
  try {
    await db.problem.createMany({
      data: [
        { unitId: unit.id, difficulty: "low", sort: 1, bodyMd: "첫째 문항 $x^2+1=5$", answerMd: "$x=2$", published: true },
        { unitId: unit.id, difficulty: "mid", sort: 1, bodyMd: "둘째 문항", answerMd: "3", published: true },
      ],
    });
  } finally {
    await db.$disconnect();
  }

  await loginAsTeacher(page, teacher2);

  // 라이브러리 목록: 사이드바 메뉴로 들어와 소단원 탭에서 교사 1의 소단원을 본다(제목·소유 교사·강좌만)
  await page.goto("/admin");
  await page.getByRole("link", { name: "라이브러리" }).first().click();
  await page.waitForURL(/\/admin\/library/);
  await expect(page.getByRole("heading", { name: "공유 라이브러리", level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "소단원·문항" }).click();
  await page.waitForURL(/kind=units/);
  const row = page.getByRole("row", { name: new RegExp(unit.title) });
  await expect(row).toContainText(teacher1.email);
  await expect(row).toContainText(`${YEAR}학년도 ${course1.subject} 1학년 1반`);
  await expectTouch(row.getByRole("link", { name: `${unit.title} 미리보기` }));

  // 미리보기: 문항(수식 렌더)과 정답을 읽는다. 고치거나 지우는 버튼은 없다
  await row.getByRole("link", { name: `${unit.title} 미리보기` }).click();
  await page.waitForURL(/\/admin\/library\/units\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name: new RegExp(unit.title), level: 1 })).toBeVisible();
  await expect(page.getByTestId("library-problem")).toHaveCount(2);
  await expect(page.getByTestId("library-problem").first().locator(".katex")).not.toHaveCount(0);
  await expect(page.getByRole("button", { name: /삭제|수정|지우기/ })).toHaveCount(0);

  // 내 강좌로 복사: 읽기 전용이 아닌 내 강좌만 고른다
  const form = page.getByRole("form", { name: "소단원 복사" });
  const copy = form.getByRole("button", { name: "내 강좌로 복사" });
  await expect(copy).toBeDisabled();
  await expectTouch(form.getByLabel("복사해 넣을 내 강좌"));
  await form.getByLabel("복사해 넣을 내 강좌").selectOption({ label: `${YEAR}학년도 ${course2.subject} 1학년 1반` });
  await expectTouch(copy);
  await copy.click();
  await expect(form.getByRole("status")).toContainText("내 강좌로 복사했습니다");

  // 내 강좌에서 본다: 소단원이 생기고 문항은 모두 비공개
  await form.getByRole("link", { name: "복사한 소단원 열기" }).click();
  await page.waitForURL(new RegExp(`/admin/courses/${course2.id}/units/[0-9a-f-]{36}$`));
  await expect(page.getByRole("heading", { name: new RegExp(unit.title), level: 1 })).toBeVisible();
  await expect(page.getByTestId("problem-row")).toHaveCount(2);
  await expect(page.getByRole("switch", { name: "하 1번 공개" })).toHaveText("비공개");
  await expect(page.getByRole("switch", { name: "중 1번 공개" })).toHaveText("비공개");
  await page.goto(`/admin/courses/${course2.id}/units`);
  await expect(page.getByRole("row", { name: new RegExp(unit.title) })).toContainText("2개");

  // 원본은 교사 1의 강좌에 그대로 있고, 교사 2는 그 강좌 화면을 열 수 없다
  await page.goto(`/admin/courses/${course1.id}/units/${unit.id}`);
  await expect(page.getByRole("heading", { name: "접근 권한이 없습니다", level: 1 })).toBeVisible();
  const check = createTestDb();
  try {
    expect(await check.unit.count({ where: { courseId: course1.id } })).toBe(1);
    expect(await check.problem.count({ where: { unitId: unit.id, published: true } })).toBe(2);
    expect(await check.unit.count({ where: { courseId: course2.id, copiedFromId: unit.id } })).toBe(1);
  } finally {
    await check.$disconnect();
  }
});
