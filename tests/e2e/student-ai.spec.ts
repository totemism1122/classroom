import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { addStudentsTo, createCourseFor, createTeacherAccount, createUnitFor, ensureSchoolYear } from "./support/fixtures";

// 이슈 #149: 문항 옆 AI 질문 창. 앱은 SDK로 가짜 Anthropic 서버(tests/e2e/support/fake-anthropic.ts, 하네스가 ANTHROPIC_BASE_URL을 돌려 둔다)를 부른다.
// 가짜 서버는 답을 두 조각으로 보내고 사이에 1.5초를 둔다. iPad(1024×768)·크롬북(1366×768) 두 프로젝트 모두에서 돈다.

test.describe.configure({ timeout: 120_000 });

const FIRST = "맞는 부분은 양변에 같은 수를 더한 것입니다.";
const SECOND = "이제 x만 남기려면 어떻게 하면 좋을까요?";

type Seed = { courseId: string; code: string };

async function seed(aiEnabled: boolean): Promise<Seed> {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(2090));
  const unit = await createUnitFor(course.id);
  const [student] = await addStudentsTo(course.id, [3]);
  const db = createTestDb();
  try {
    await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "x + 1 = 3일 때 x를 구하시오.", published: true } });
    if (aiEnabled) await db.aiSettings.create({ data: { courseId: course.id, enabled: true } });
  } finally {
    await db.$disconnect();
  }
  return { courseId: course.id, code: student.code };
}

const hydrated = (page: Page) => page.waitForFunction(() => Object.keys(document).some((k) => k.startsWith("__reactContainer")));

async function openProblems(page: Page, s: Seed): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(s.code);
  await page.waitForURL(`**/courses/${s.courseId}`);
  await hydrated(page);
  await page.waitForLoadState("networkidle");
  await page.locator("#app-sidebar").getByRole("link", { name: "연습문제" }).click();
  await page.waitForURL(`**/courses/${s.courseId}/problems`);
  await expect(page.getByTestId("problem-surface")).toBeVisible();
}

test("질문하면 답이 조각조각 나타나고, 다시 열어도 기록이 남아 있다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);

  const panel = page.getByTestId("ai-panel");
  await expect(panel).toBeVisible();
  const submit = panel.getByRole("button", { name: "질문하기" });
  expect((await submit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(submit).toBeDisabled(); // 빈 질문은 보내지 않는다

  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await submit.click();

  // 첫 조각은 보이고 둘째 조각은 아직 없다: 스트리밍 중이다.
  const reply = panel.locator('[data-role="assistant"]');
  await expect(reply).toContainText(FIRST);
  await expect(reply).not.toContainText(SECOND);
  await expect(panel.getByRole("button", { name: "답하는 중…" })).toBeDisabled();
  await expect(reply).toContainText(SECOND);
  await expect(panel.getByRole("button", { name: "질문하기" })).toBeDisabled(); // 질문 칸이 비어 있다
  await expect(panel.locator('[data-role="user"]')).toContainText("어디서 시작해요?");

  // 이름·번호는 화면의 안내처럼 서버가 AI에 보내지 않는다(시험은 DB 쪽). 여기서는 기록이 남았는지만 본다.
  await page.reload();
  await hydrated(page);
  await expect(page.getByTestId("ai-panel").locator('[data-role="assistant"]')).toContainText(SECOND);
  await expect(page.getByTestId("ai-panel").locator('[data-role="user"]')).toContainText("어디서 시작해요?");
});

test("AI가 꺼진 강좌에는 질문 창이 없다", async ({ page }) => {
  const s = await seed(false);
  await openProblems(page, s);
  await expect(page.getByTestId("problem-body")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expect(page.getByTestId("ai-panel")).toHaveCount(0);
});
