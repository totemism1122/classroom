import { expect, test, type Page } from "@playwright/test";
import { createCourseFor, createTeacherAccount, ensureSchoolYear, addStudentsTo } from "./support/fixtures";
import { createTestDb } from "../db/helpers";
import { ASSESSMENT_TITLE, closeTabToday, expectSaved, hydrated, loginStudent, pendingKeys, saveState, seedSheetCourse } from "./support/sheets";

// 뒤로 가기로 돌아온 홈·표 목록은 그 사이의 저장·제출을 보인다(이슈 339 리뷰). Next의 화면 캐시가 옛 화면을 되살리므로, 쓴 것이 있을 때만 한 번 다시 읽는다.
// 아무것도 쓰지 않았으면 다시 읽지 않는다(이슈 322).

test.use({ serviceWorkers: "block" });

const todo = (page: Page) => page.getByTestId("home-todo");
const todoList = (page: Page) => page.getByRole("region", { name: "지금 할 것" });

/** 이 주소를 새로 읽은(router.refresh) 횟수 */
function countReads(page: Page, path: string): () => number {
  let reads = 0;
  page.on("request", (request) => {
    const headers = request.headers();
    if (new URL(request.url()).pathname === path && headers.rsc === "1" && !headers["next-router-prefetch"] && !headers["next-router-segment-prefetch"]) reads += 1;
  });
  return () => reads;
}

const ready = async (page: Page) => {
  await expect(page.getByTestId("save-status")).toBeVisible();
  await expect(page.getByRole("button", { name: /^(제출|행 추가)$/ })).toBeEnabled();
};
const fillNames = async (page: Page) => {
  await page.getByLabel("1번째 행 이름", { exact: true }).fill("가");
  await page.getByLabel("2번째 행 이름", { exact: true }).fill("나");
  await page.getByLabel("2번째 행 점수", { exact: true }).focus();
};
const submit = async (page: Page) => {
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "제출" }).click();
  await expect(page.getByTestId("submit-message")).toContainText("제출했습니다");
};

test("홈에서 쓰고 뒤로 오면 채운 행 수와 「이어서 쓰기」가 되고, 제출하고 뒤로 오면 「지금 할 것」에서 빠진다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(todo(page)).toContainText("필수 칸을 채운 행 0 / 2");
  await todo(page).getByRole("link", { name: "쓰기 시작" }).click();
  await ready(page);
  await fillNames(page);
  await expectSaved(page);
  await page.goBack();
  await expect(todo(page)).toContainText("필수 칸을 채운 행 2 / 2");

  await todo(page).getByRole("link", { name: "이어서 쓰기" }).click();
  await ready(page);
  await submit(page);
  await page.goBack();
  await expect(page.getByText("지금 열린 과제가 없습니다")).toBeVisible();
  await expect(todoList(page)).toHaveCount(0);
});

test("저장이 아직 가는 중에 뒤로 와도 저장이 끝난 뒤의 내용을 보인다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  await loginStudent(page, seed.students[0].code, seed.courseId);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/courses/*/templates/*/entry", async (route) => {
    await gate;
    await route.continue();
  });
  await todo(page).getByRole("link", { name: "쓰기 시작" }).click();
  await ready(page);
  const sent = page.waitForRequest("**/api/courses/*/templates/*/entry");
  await fillNames(page);
  await sent;
  await page.goBack();
  await expect(todo(page).getByRole("link", { name: "쓰기 시작" })).toBeVisible();
  release();
  await expect(todo(page)).toContainText("필수 칸을 채운 행 2 / 2");
  await expect(todo(page).getByRole("link", { name: "이어서 쓰기" })).toBeVisible();
});

test("인터넷이 끊긴 채 뒤로 와도 홈이 남고, 돌아오면 보관분을 보낸 뒤 새 상태가 된다", async ({ page, context }) => {
  const seed = await seedSheetCourse(1);
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await todo(page).getByRole("link", { name: "쓰기 시작" }).click();
  await ready(page);
  await page.getByLabel("1번째 행 이름", { exact: true }).fill("가");
  await page.getByLabel("1번째 행 점수", { exact: true }).focus();
  await expectSaved(page); // 끊기기 전의 저장은 홈이 아직 보지 못한 쓰기다
  await context.setOffline(true);
  await page.getByLabel("2번째 행 이름", { exact: true }).fill("나");
  await page.getByLabel("2번째 행 점수", { exact: true }).focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });

  await page.goBack();
  await expect(todo(page)).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(todo(page), "오류 화면이 되지 않는다").toBeVisible();

  await context.setOffline(false);
  await expect(todo(page)).toContainText("필수 칸을 채운 행 2 / 2", { timeout: 45_000 });
  await expect.poll(() => pendingKeys(page)).toEqual([]);
});

test("탭이 닫힌 것을 안 뒤 인터넷이 끊긴 채 홈으로 돌아와도 홈이 남고, 돌아오면 다시 읽는다", async ({ page, context }) => {
  const seed = await seedSheetCourse(1);
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await todo(page).getByRole("link", { name: "쓰기 시작" }).click();
  await ready(page);
  await closeTabToday(seed.courseId, "assessment");
  const told = page.waitForResponse("**/api/courses/*/access");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await told;
  await context.setOffline(true);

  await page.goBack();
  await expect(todo(page)).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(todo(page), "오류 화면이 되지 않는다").toBeVisible();

  await context.setOffline(false);
  await expect(page.getByText("지금 열린 과제가 없습니다")).toBeVisible({ timeout: 45_000 });
});

test("아무것도 쓰지 않고 오가면 홈을 다시 읽지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  const reads = countReads(page, `/courses/${seed.courseId}`);
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await page.waitForLoadState("networkidle");
  expect(reads(), "처음 들어올 때").toBe(0);
  await todo(page).getByRole("link", { name: "쓰기 시작" }).click();
  await ready(page);
  await page.goBack();
  await expect(todo(page)).toBeVisible();
  await page.waitForTimeout(1000);
  expect(reads(), "바뀐 것이 없다").toBe(0);
});

for (const [mode, title, before, after] of [
  ["assessment", ASSESSMENT_TITLE, "시작 전", "제출함"],
  ["portfolio", "독서 기록", "시작 전", "작성 중"],
] as const) {
  test(`${mode} 목록에서 들어가 쓰고 뒤로 오면 상태가 「${after}」다`, async ({ page }) => {
    const seed = await seedSheetCourse(1);
    await loginStudent(page, seed.students[0].code, seed.courseId);
    await page.goto(`/courses/${seed.courseId}/${mode}`);
    await hydrated(page);
    const item = page.getByTestId("sheet-item").filter({ hasText: title });
    await expect(item).toContainText(before);
    await item.click();
    await ready(page);
    if (mode === "assessment") {
      await fillNames(page);
      await expectSaved(page);
      await submit(page);
    } else {
      await page.getByRole("button", { name: "행 추가" }).click();
      await page.getByLabel("1번째 행 책 제목", { exact: true }).fill("책");
      await page.getByLabel("1번째 행 읽은 날", { exact: true }).focus();
      await expectSaved(page);
    }
    await page.goBack();
    await expect(item).toContainText(after);
  });
}

test("읽기 전용 학년도의 과제는 「지금 할 것」에 넣지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse(1, 2072);
  const db = createTestDb();
  const yearId = (await db.course.findUniqueOrThrow({ where: { id: seed.courseId } })).schoolYearId;
  try {
    await db.schoolYear.update({ where: { id: yearId }, data: { readOnly: true } });
    await loginStudent(page, seed.students[0].code, seed.courseId);
    await expect(page.getByText("지금 열린 과제가 없습니다")).toBeVisible();
    await expect(todoList(page)).toHaveCount(0);
    await expect(page.getByRole("link", { name: /쓰기 시작|이어서 쓰기/ })).toHaveCount(0);
  } finally {
    await db.schoolYear.update({ where: { id: yearId }, data: { readOnly: false } });
    await db.$disconnect();
  }
});

test("홈의 세 묶음이 비면 한 칸이고, 새로 읽어 글이 생기면 오른쪽을 다시 붙이지 않고 두 칸이 된다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(2088));
  const [student] = await addStudentsTo(course.id, [5]);
  await loginStudent(page, student.code, course.id);
  const main = page.getByRole("heading", { level: 1 });
  const layout = async () => {
    const heading = (await main.boundingBox())!;
    const container = (await page.locator("#main-content").boundingBox())!;
    return heading.x - container.x;
  };
  expect(await layout(), "목록 칸이 없다").toBeLessThan(80);
  await main.evaluate((node) => Object.assign(node, { kept: true }));

  const db = createTestDb();
  try {
    await db.material.create({ data: { courseId: course.id, category: "document", title: "새 안내", published: true } });
  } finally {
    await db.$disconnect();
  }
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(500);
  expect(await layout(), "새로 읽기 전에는 그대로").toBeLessThan(80);

  // 탭의 열림이 달라지면 다시 읽는다
  await page.route("**/api/courses/*/access", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.tabs.assessment.open = false;
    await route.fulfill({ response, json: body });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByRole("region", { name: "새로 올라온 것" })).toBeVisible();
  expect(await layout(), "두 칸").toBeGreaterThan(300);
  expect(await main.evaluate((node) => "kept" in node), "오른쪽은 그대로 붙어 있다").toBe(true);
});
