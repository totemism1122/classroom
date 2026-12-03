import { expect, test, type Page } from "@playwright/test";
import { today } from "@/lib/time";
import { remainingSchoolDays } from "@/modules/ai/budget-calc";
import { createTestDb } from "../db/helpers";
import { currentSchoolYear, exclusiveAiGlobal } from "./support/ai-e2e";
import { addStudentsTo, createCourseFor, createTeacherAccount, createUnitFor, ensureSchoolYear } from "./support/fixtures";

// 이슈 #149: 문항 옆 AI 질문 창. 앱은 SDK로 가짜 Anthropic 서버(tests/e2e/support/fake-anthropic.ts, 하네스가 ANTHROPIC_BASE_URL을 돌려 둔다)를 부른다.
// 가짜 서버는 답을 두 조각으로 보내고 사이에 1.5초를 둔다. iPad(1024×768)·크롬북(1366×768) 두 프로젝트 모두에서 돈다.

test.describe.configure({ timeout: 120_000 });
// 학교 전체 스위치·남은 수업일을 바꾸는 admin-ai.spec이 같은 DB를 쓰므로 잠금 안에서 돈다(이슈 #151).
exclusiveAiGlobal(test);

const FIRST = "맞는 부분은 양변에 같은 수를 더한 것입니다.";
const SECOND = "이제 x만 남기려면 어떻게 하면 좋을까요?";

// 일일 전체 상한이 오늘 속한 학년도와 이번 달 남은 수업일에 달려 있다(ADR 0024 4절): 오늘을 품은 학년도에 강좌를 둔다.
// 월말 주말처럼 남은 수업일이 0이면 AI가 꺼지는 날이라 이 시험은 건너뛴다.
const TODAY = today();
const SCHOOL_YEAR = currentSchoolYear();
const NO_SCHOOL_DAYS = remainingSchoolDays({ today: TODAY, yearStart: `${SCHOOL_YEAR}-03-02`, yearEnd: `${SCHOOL_YEAR + 1}-02-28`, closures: [] }) === 0;
test.skip(NO_SCHOOL_DAYS, "오늘은 이번 달 남은 수업일이 0이라 AI 상한이 0이다");

type Seed = { courseId: string; code: string };

async function seed(aiEnabled: boolean): Promise<Seed> {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(SCHOOL_YEAR));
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

// 이슈 #150: 연결이 끊기면 다시 보내기 전에 내 기록을 읽어 저장 여부를 확인한다(중복 질문·비용 방지).
test("연결이 끊겨도 서버가 기록했으면 저장된 대화를 보이고 다시 보내기를 내지 않는다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  // 서버는 끝까지 받아 기록하지만 브라우저에는 연결 오류로 보인다.
  await page.route("**/ai/ask", async (route) => {
    await route.fetch();
    await route.abort("connectionreset");
  });
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  await expect(panel.getByRole("alert")).toContainText("저장되었습니다");
  await expect(panel.locator('[data-role="assistant"]')).toContainText(SECOND);
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
});

test("연결이 끊겨 서버에 닿지 못했으면 몇 번 다시 확인한 뒤에야 다시 보내기가 남는다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  await page.route("**/ai/ask", (route) => route.abort("connectionreset"));
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  // 다시 확인하는 동안(약 12초)은 보내기 버튼이 막혀 있고 다시 보내기는 나오지 않는다.
  await expect(panel.getByRole("button", { name: "답하는 중…" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByRole("alert")).toContainText("보내지 못");
});

test("첫 글자 전에 끊겼어도 조금 뒤에 서버가 기록하면 다시 확인해 저장된 대화를 보인다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  // 브라우저는 곧바로 끊기지만 서버는 요청을 받아 답을 쓰는 중이다(기록은 1.5초 넘게 걸린다): 처음 확인에는 없고 다시 확인하면 있다.
  await page.route("**/ai/ask", async (route) => {
    void route.fetch().catch(() => undefined);
    await route.abort("connectionreset");
  });
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  await expect(panel.getByRole("alert")).toContainText("저장되었습니다", { timeout: 30_000 });
  await expect(panel.locator('[data-role="assistant"]')).toContainText(SECOND);
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
});

// 이슈 #151: 답을 한 조각이라도 받은 뒤 끊기면 "보내지 못했습니다·다시 보내기"를 내지 않는다(서버가 아직 받는 중이거나 이미 기록했을 수 있어 다시 보내면 중복 질문·비용이 된다).
test("답을 받던 중 끊겼는데 서버가 기록했으면 저장된 대화를 보이고 다시 보내기는 없다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  // 서버는 끝까지 받아 기록하지만 브라우저는 첫 글자 조각만 받고 끝 표시 없이 닫힌다.
  await page.route("**/ai/ask", async (route) => {
    const response = await route.fetch();
    const events = (await response.text()).split("\n\n").filter((chunk) => chunk.startsWith("data: "));
    const firstText = events.findIndex((chunk) => chunk.includes('"type":"text"'));
    await route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: `${events.slice(0, firstText + 1).join("\n\n")}\n\n` });
  });
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  await expect(panel.getByRole("alert")).toContainText("저장되었습니다");
  await expect(panel.locator('[data-role="assistant"]')).toContainText(SECOND);
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
});

test("답을 받던 중 끊겼고 기록이 확인되지 않으면 기록에서 확인하라고만 안내하고 다시 보내기는 없다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  // 서버에 닿지 않은 채 첫 조각만 온 응답: 기록이 생기지 않는다. 몇 번 다시 확인한 뒤(약 12초) 안내만 남긴다.
  await page.route("**/ai/ask", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: 'data: {"type":"text","text":"맞는 부분은"}\n\n' }));
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  await expect(panel.getByRole("alert")).toContainText("답이 끊겼습니다", { timeout: 30_000 });
  await expect(panel.getByRole("alert")).toContainText("기록에서 확인");
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
  await expect(panel.getByText("보내지 못했습니다.")).toHaveCount(0);
  await expect(panel.locator('[data-role="assistant"]')).toContainText("맞는 부분은");
});
