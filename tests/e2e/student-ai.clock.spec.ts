import { expect, test, type Locator, type Page } from "@playwright/test";
import { toTimeColumn } from "../../src/lib/time";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { currentSchoolYear, exclusiveAiGlobal } from "./support/ai-e2e";
import { exclusiveClock, setServerClock } from "./support/clock";
import { watchViolations } from "./support/csp-watch";
import { answerDuringNextInput } from "./support/held-answer";
import { traceInputs } from "./support/input-trace";
import { addStudentsTo, createCourseFor, createTeacherAccount, createUnitFor, ensureSchoolYear } from "./support/fixtures";

// 이슈 #149: 문항 옆 AI 질문 창. 앱은 SDK로 가짜 Anthropic 서버(tests/e2e/support/fake-anthropic.ts, 하네스가 ANTHROPIC_BASE_URL을 돌려 둔다)를 부른다.
// 가짜 서버는 답을 두 조각으로 보내고 사이에 1.5초를 둔다. iPad(1024×768)·크롬북(1366×768) 두 시계 프로젝트에서 돈다.
// 서버 시계는 시험 시계(ADR 0025)로 고정한다: 일일 전체 상한이 이번 달 남은 수업일에 달려 있어(ADR 0024 4절) 실제 오늘이 월말 주말이면 AI가 꺼진다.
// 그래서 평일 한낮(남은 수업일이 있다)과 월말 토요일(남은 수업일 0)을 시계로 정해 둔다. 날짜 때문에 건너뛰는 시험은 없다.

test.describe.configure({ timeout: 120_000 });
// 시계는 프로젝트마다 하나라 파일들이 나눠 쓰고, 학교 전체 스위치·남은 수업일을 바꾸는 admin-ai spec이 같은 DB를 쓰므로 잠금 안에서 돈다(이슈 #151). 시계 잠금을 먼저 잡는다.
exclusiveClock(test);
exclusiveAiGlobal(test);

const FIRST = "맞는 부분은 양변에 같은 수를 더한 것입니다.";
const SECOND = "이제 x만 남기려면 어떻게 하면 좋을까요?";

/** 수요일 한낮: 4월 남은 수업일이 있다(2027학년도, 3월 2일 시작). */
const WEEKDAY = { at: "2027-04-14T10:00:00+09:00", date: "2027-04-14" };
/** 7월 31일 토요일: 이번 달 남은 수업일이 0이라 일일 AI 상한이 0이다. */
const MONTH_END_SATURDAY = { at: "2027-07-31T10:00:00+09:00", date: "2027-07-31" };
const SCHOOL_YEAR = currentSchoolYear(WEEKDAY.date);

test.beforeEach(async ({}, info) => setServerClock(info, WEEKDAY));

type Seed = { courseId: string; code: string; teacher: Awaited<ReturnType<typeof createTeacherAccount>> };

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
  return { courseId: course.id, code: student.code, teacher };
}

const hydrated = (page: Page) => page.waitForFunction(() => Object.keys(document).some((k) => k.startsWith("__reactContainer")));

async function openProblems(page: Page, s: Seed): Promise<void> {
  await traceInputs(page, "#ai-question"); // 이슈 241 진단
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(s.code);
  await page.waitForURL(`**/courses/${s.courseId}`);
  await hydrated(page);
  await page.waitForLoadState("networkidle");
  await page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "연습문제" }).click();
  await page.waitForURL(`**/courses/${s.courseId}/problems`);
  await expect(page.getByTestId("problem-surface")).toBeVisible();
}

test("질문 칸과 「내 풀이」: 서버 답이 오는 순간에 넣은 글자가 빠지지 않는다(이슈 241)", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  const panel = page.getByTestId("ai-panel");
  await panel.getByText("내 풀이 함께 보내기(선택)").click();

  for (const name of ["질문", "내 풀이"]) {
    const box = panel.getByLabel(name, { exact: true });
    await box.fill("가");
    await answerDuringNextInput(page, `/api/courses/${s.courseId}/access`);
    await page.keyboard.insertText("새");
    await expect(box).toHaveValue("가새");
  }
});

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

test("답의 수식만 그리고 금액·HTML·마크다운·잘못된 수식·금지 명령은 글자 그대로다(교사 화면도)", async ({ page, browser, baseURL }) => {
  const s = await seed(true);
  const violations = await watchViolations(page);
  let dialogs = 0;
  page.on("dialog", (dialog) => {
    dialogs += 1;
    void dialog.dismiss();
  });
  await openProblems(page, s);
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("[수식 시험] $y$는 뭐예요?");
  await panel.getByRole("button", { name: "질문하기" }).click();

  const reply = panel.locator('[data-role="assistant"]');
  const formulas = reply.getByTestId("ai-math");
  // 첫 조각: 닫힌 수식은 그리고, 닫히지 않은 것은 글자 그대로다.
  await expect(formulas.locator(".katex")).toHaveCount(1);
  await expect(reply).toContainText("$5에서 $10 사이이고 $$x=");
  await formulas.first().evaluate((element) => element.firstElementChild!.setAttribute("data-first", ""));

  const check = async (bubble: Locator) => {
    await expect(bubble.locator(".katex-display")).toHaveCount(1);
    await expect(bubble.getByTestId("ai-math").locator(".katex")).toHaveCount(2); // 셋째는 잘못된 수식
    await expect(bubble).toContainText("$5에서 $10 사이");
    await expect(bubble).toContainText("<img src=x onerror=alert(1)> **굵게** $\\href{javascript:alert(1)}{누르기}$ $\\frac{1}$");
    await expect(bubble.locator("img, a, strong")).toHaveCount(0);
  };
  await check(reply);
  await expect(reply.locator("[data-first]"), "이어지는 조각이 이미 그린 수식을 다시 그리지 않는다").toHaveCount(1);
  // 학생의 질문은 수식으로 그리지 않는다
  await expect(panel.locator('[data-role="user"]')).toContainText("$y$");
  await expect(panel.locator('[data-role="user"] .katex')).toHaveCount(0);
  // 폭 375에서도 말풍선이 화면을 넓히지 않는다
  await page.setViewportSize({ width: 375, height: 700 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

  const teacher = await (await browser.newContext({ baseURL })).newPage();
  try {
    await loginAsTeacher(teacher, s.teacher);
    await teacher.goto(`/admin/courses/${s.courseId}/ai/threads`);
    await teacher.getByRole("button", { name: /대화 보기/ }).click();
    await check(teacher.getByTestId("thread-detail").locator('[data-role="assistant"]'));
  } finally {
    await teacher.context().close();
  }
  expect(await violations()).toEqual([]);
  expect(dialogs).toBe(0);
});

test("문장 속 수식은 글자 줄에 놓이고, 따로 한 줄 수식에 빈 줄이 없고, 넘치는 수식만 초점을 받아 가로로 민다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  await page.setViewportSize({ width: 375, height: 700 });
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("[수식 모양]");
  await panel.getByRole("button", { name: "질문하기" }).click();

  const reply = panel.locator('[data-role="assistant"]');
  const formulas = reply.getByTestId("ai-math");
  await expect(formulas.locator(".katex")).toHaveCount(5);
  await expect(formulas.nth(0)).toHaveCSS("display", "inline");
  await expect(formulas.nth(1)).toHaveCSS("display", "inline");
  // 따로 한 줄 수식: 앞 글과 뒤 글 사이에 빈 줄이 없다
  const gaps = await formulas.nth(2).evaluate((element) => {
    const rect = (node: ChildNode) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()];
    };
    const own = element.getBoundingClientRect();
    return { above: own.top - rect(element.previousSibling!).at(-1)!.bottom, below: rect(element.nextSibling!)[0].top - own.bottom };
  });
  expect(gaps.above).toBeLessThan(12);
  expect(gaps.below).toBeLessThan(12);

  // 넘치는 것(긴 문장 속 수식, 긴 한 줄 수식)만 초점을 받고 이름이 있다
  const wide = reply.getByRole("group", { name: "넓은 수식, 좌우로 밀어 보기" });
  await expect(wide).toHaveCount(2);
  for (const box of await wide.all()) {
    // 말풍선이 밖을 자르므로 초점 테두리(약 3px)가 들어갈 자리가 있어야 한다
    const inset = await box.evaluate((el) => {
      const [own, bubble] = [el.getBoundingClientRect(), el.closest("li")!.getBoundingClientRect()];
      return Math.min(own.left - bubble.left, bubble.right - own.right, bubble.bottom - own.bottom);
    });
    expect(inset).toBeGreaterThanOrEqual(4);
    await expect(box).toHaveAttribute("tabindex", "0");
    await expect(box).toHaveCSS("overflow-x", "auto");
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

  // 넓어지면 넘치지 않으므로 보통 문장 속 수식으로 돌아온다
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(wide).toHaveCount(0);
  await expect(formulas.nth(3)).toHaveCSS("display", "inline");
});

/** 답의 큰 사각형이 말풍선 밖의 무엇도 덮지 않고(자리가 없어도 잘린다) 페이지가 옆으로 넘치지 않는다. */
async function expectClipped(bubble: Locator): Promise<void> {
  await expect(bubble.locator(".katex .rule")).toHaveCount(2);
  for (const rule of await bubble.locator(".katex .rule").all()) {
    const seen = await rule.evaluate((element) => {
      const li = element.closest("li")!;
      li.scrollIntoView({ block: "center" });
      const [own, box] = [element.getBoundingClientRect(), li.getBoundingClientRect()];
      let outside = 0;
      let covered = 0;
      for (let x = Math.max(own.left, 0) + 2; x < Math.min(own.right, innerWidth); x += 8) {
        for (let y = Math.max(own.top, 0) + 2; y < Math.min(own.bottom, innerHeight); y += 8) {
          if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) continue;
          outside += 1;
          if (li.contains(document.elementFromPoint(x, y))) covered += 1;
        }
      }
      return { outside, covered };
    });
    expect(seen.outside, "사각형이 말풍선 밖까지 뻗는다(시험이 헛돌지 않게)").toBeGreaterThan(0);
    expect(seen.covered).toBe(0);
  }
  expect(await bubble.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
}

test("자리 없이 밖을 덮는 수식은 답 말풍선에서 잘린다(교사 화면도, 폭 375)", async ({ page, browser, baseURL }) => {
  const s = await seed(true);
  await openProblems(page, s);
  await page.setViewportSize({ width: 375, height: 700 });
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("[수식 덮기]");
  await panel.getByRole("button", { name: "질문하기" }).click();
  const reply = panel.locator('[data-role="assistant"]');
  await expect(reply).toContainText("끝");
  await expectClipped(reply);

  const teacher = await (await browser.newContext({ baseURL })).newPage();
  try {
    await loginAsTeacher(teacher, s.teacher);
    await teacher.setViewportSize({ width: 375, height: 700 });
    await teacher.goto(`/admin/courses/${s.courseId}/ai/threads`);
    await teacher.getByRole("button", { name: /대화 보기/ }).click();
    await expectClipped(teacher.getByTestId("thread-detail").locator('[data-role="assistant"]'));
  } finally {
    await teacher.context().close();
  }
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
  test.slow();
  const s = await seed(true);
  await openProblems(page, s);
  await page.route("**/ai/ask", (route) => route.abort("connectionreset"));
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  // 다시 확인하는 동안(약 20초)은 보내기 버튼이 막혀 있고 다시 보내기는 나오지 않는다.
  await expect(panel.getByRole("button", { name: "답하는 중…" })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByRole("alert")).toContainText("보냈는지 확인하지 못");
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

// 이슈 #151: 답을 한 조각이라도 받은 뒤 끊기면 "답을 받지 못했습니다·다시 보내기"를 내지 않는다(서버가 아직 받는 중이거나 이미 기록했을 수 있어 다시 보내면 중복 질문·비용이 된다).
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
  test.slow();
  const s = await seed(true);
  await openProblems(page, s);
  // 서버에 닿지 않은 채 첫 조각만 온 응답: 기록이 생기지 않는다. 몇 번 다시 확인한 뒤(약 20초) 안내만 남긴다.
  await page.route("**/ai/ask", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: 'data: {"type":"text","text":"맞는 부분은"}\n\n' }));
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  await expect(panel.getByRole("alert")).toContainText("답이 끊겼습니다", { timeout: 30_000 });
  await expect(panel.getByRole("alert")).toContainText("기록에서 확인");
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
  await expect(panel.getByText("답을 받지 못했습니다")).toHaveCount(0);
  await expect(panel.locator('[data-role="assistant"]')).toContainText("맞는 부분은");
});

test("답을 다 받은 뒤 저장만 실패하면 저장하지 못했다고 보인다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  const events = ['{"type":"text","text":"맞는 부분은"}', '{"type":"error","code":"record_failed","message":"답을 저장하지 못했습니다. 다시 질문해 주세요."}'];
  await page.route("**/ai/ask", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: events.map((e) => `data: ${e}\n\n`).join("") }));
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  await expect(panel.getByText("저장하지 못했습니다.", { exact: true })).toBeVisible();
  await expect(panel.getByText("답을 받지 못했습니다.", { exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toBeVisible();
});

// 이슈 #264: 답을 받지 못한 질문은 질문 칸에 되돌려 주고, 저장된 것은 볼 때만 "(답을 받지 못했습니다)"를 붙인다.
test("답을 받지 못하면 질문이 칸에 돌아오고, 그 사이 새로 쓴 글은 덮지 않는다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  let release = () => {};
  let gate = Promise.resolve();
  await page.route("**/ai/ask", async (route) => {
    await gate;
    await route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: 'data: {"type":"error","code":"ai_failed","message":"답을 받지 못했습니다. 잠시 뒤 다시 질문해 주세요."}\n\n' });
  });
  const panel = page.getByTestId("ai-panel");
  const box = panel.getByLabel("질문", { exact: true });
  const retry = panel.getByRole("button", { name: "다시 보내기" });
  await box.fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  await expect(retry).toBeVisible();
  await expect(panel.getByText("답을 받지 못했습니다.", { exact: true })).toBeVisible();
  await expect(box).toHaveValue("어디서 시작해요?");
  // 다시 보내는 동안 칸은 비고, 그 사이 쓴 글은 실패해도 남는다.
  gate = new Promise<void>((resolve) => (release = resolve));
  await retry.click();
  await expect(box).toHaveValue("");
  await box.fill("다른 질문");
  release();
  await expect(retry).toBeVisible();
  await expect(box).toHaveValue("다른 질문");
});

test("저장된 답 없는 질문에는 답을 받지 못했다는 표시가 붙는다", async ({ page }) => {
  const s = await seed(true);
  const db = createTestDb();
  try {
    const problem = await db.problem.findFirstOrThrow({ where: { unit: { courseId: s.courseId } } });
    const student = await db.student.findFirstOrThrow({ where: { courseId: s.courseId } });
    const base = { courseId: s.courseId, studentId: student.id };
    const thread = await db.aiThread.create({ data: { ...base, problemId: problem.id } });
    await db.aiMessage.create({ data: { ...base, threadId: thread.id, role: "user", content: "어디서 시작해요?" } });
  } finally {
    await db.$disconnect();
  }
  await openProblems(page, s);
  const panel = page.getByTestId("ai-panel");
  await expect(panel.locator('[data-role="user"]')).toContainText("(답을 받지 못했습니다)");
  await expect(panel.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
});

// 이슈 #270: 남은 횟수는 서버가 센 값이고, 답이 끝날 때와 화면으로 돌아올 때 다시 맞춘다.
test("남은 횟수와 안내를 보이고, 답 뒤와 다른 곳에서 물은 뒤에 맞춘다. 좁은 화면에서도 질문 칸이 바로 보인다", async ({ page }) => {
  const s = await seed(true);
  await openProblems(page, s);
  const panel = page.getByTestId("ai-panel");
  const quota = panel.getByTestId("ai-quota");
  await expect(panel).toContainText("답이 틀릴 수 있어요. 대화는 선생님이 볼 수 있어요.");
  await expect(panel).toContainText("이름·번호는 AI에게 보내지 않습니다.");
  await expect(quota).toHaveText("오늘 30번 남음");
  // 좁은 화면(대화가 없을 때): 제목 아래 안내가 질문 칸을 밀어내지 않는다.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 375, height: 667 });
  const heading = (await panel.getByRole("heading").boundingBox())!;
  const box = (await panel.getByLabel("질문", { exact: true }).boundingBox())!;
  expect(box.y - heading.y).toBeLessThan(200);
  await page.setViewportSize(size);
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  await expect(quota).toHaveText("오늘 29번 남음", { timeout: 30_000 });

  const db = createTestDb();
  try {
    const thread = await db.aiThread.findFirstOrThrow({ where: { courseId: s.courseId } });
    await db.aiMessage.create({ data: { threadId: thread.id, courseId: s.courseId, studentId: thread.studentId, role: "user", content: "다른 탭", createdAt: new Date(WEEKDAY.at) } });
  } finally {
    await db.$disconnect();
  }
  // 화면으로 돌아오면 focus와 visibilitychange가 함께 온다: 기록은 한 번만 읽는다.
  let reads = 0;
  page.on("request", (r) => void (r.url().includes("/ai/threads/mine") && reads++));
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(quota).toHaveText("오늘 28번 남음");
  expect(reads).toBe(1);
});

// 이슈 #193: 수행평가가 진행 중이면 AI에게 물을 수 없다. 화면을 열어 둔 채 평가가 시작되고 끝나도 서버 시계를 따라 바뀐다.
test("수행평가가 시작되면 질문이 잠기고 이유가 보이며, 끝나면 다시 질문할 수 있다", async ({ page }, info) => {
  const s = await seed(true);
  const db = createTestDb();
  try {
    // 수요일 10:00~11:00. 시계를 평가 직전·직후로 옮겨 가며 본다.
    await db.accessWindow.create({ data: { courseId: s.courseId, tab: "assessment", weekday: 3, startTime: toTimeColumn(10 * 3600), endTime: toTimeColumn(11 * 3600) } });
  } finally {
    await db.$disconnect();
  }
  setServerClock(info, { at: "2027-04-14T09:59:30+09:00" });
  await openProblems(page, s);

  const panel = page.getByTestId("ai-panel");
  const submit = panel.getByRole("button", { name: "질문하기" });
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await expect(submit).toBeEnabled();

  const blocked = panel.getByTestId("ai-assessment-blocked");
  await expect(blocked).toContainText("수행평가 시간에는 AI에게 질문할 수 없습니다.", { timeout: 45_000 });
  await expect(submit).toBeDisabled();

  setServerClock(info, { at: "2027-04-14T10:59:50+09:00" });
  await page.evaluate(() => window.dispatchEvent(new Event("online"))); // 바로 다시 묻게 한다
  await expect(blocked).toHaveCount(0, { timeout: 45_000 });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(panel.locator('[data-role="assistant"]')).toContainText(SECOND);
});

test("평가 때문에 거부된 안내는 한 번만 보이고 평가가 끝나면 지워지며, 다른 안내는 남는다", async ({ page }) => {
  const s = await seed(true);
  // AI 창은 대화 기록을 받은 뒤에야 평가 상태를 묻는다. 그 응답을 먼저 받아야 아래의 "화면이 아직 모르는" 순서가 된다(다음 확인은 30초 뒤, 이슈 231).
  const panelAsked = page.waitForResponse((res) => res.url().endsWith("/access") && (res.request().headers().referer ?? "").endsWith("/problems"));
  await openProblems(page, s);
  await panelAsked;
  const panel = page.getByTestId("ai-panel");
  const message = panel.getByText("수행평가 시간에는 AI에게 질문할 수 없습니다.");
  const blocked = panel.getByTestId("ai-assessment-blocked");
  const db = createTestDb();
  const startAssessment = () =>
    db.manualOpen.create({ data: { courseId: s.courseId, tab: "assessment", createdAt: new Date("2027-04-14T09:00:00+09:00"), untilAt: new Date("2027-04-14T11:00:00+09:00") } });
  const askAgainNow = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
  const ask = async () => {
    await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
    await panel.getByRole("button", { name: "질문하기" }).click();
  };
  try {
    // 화면이 평가 시작을 알기 전에 보낸 질문: 서버의 423 안내가 먼저 나오고, 화면이 따라온 뒤에도 문구는 한 번이다.
    await startAssessment();
    await ask();
    await expect(message).toHaveCount(1);
    await askAgainNow();
    await expect(blocked).toBeVisible();
    await expect(message).toHaveCount(1);
    await db.manualOpen.deleteMany({ where: { courseId: s.courseId } });
    await askAgainNow();
    await expect(blocked).toHaveCount(0);
    await expect(message).toHaveCount(0);

    // 평가와 무관한 안내는 평가가 시작되고 끝나도 남는다.
    await page.route("**/ai/ask", (route) => route.fulfill({ status: 429, json: { error: { code: "x", message: "다른 안내입니다." } } }));
    await ask();
    await expect(panel.getByRole("alert")).toContainText("다른 안내입니다.");
    await startAssessment();
    await askAgainNow();
    await expect(blocked).toBeVisible();
    await db.manualOpen.deleteMany({ where: { courseId: s.courseId } });
    await askAgainNow();
    await expect(blocked).toHaveCount(0);
    await expect(panel.getByRole("alert")).toContainText("다른 안내입니다.");
  } finally {
    await db.$disconnect();
  }
});

// 남은 수업일이 0인 날(월말 주말): 일일 전체 상한이 0이라 질문은 막히고 안내가 나온다. 예전에는 이런 날 이 파일 전체가 skip됐다.
test("월말 주말처럼 이번 달 남은 수업일이 0이면 질문이 막히고 사용량 안내가 나온다", async ({ page }, info) => {
  expect(currentSchoolYear(MONTH_END_SATURDAY.date)).toBe(SCHOOL_YEAR);
  const s = await seed(true);
  setServerClock(info, MONTH_END_SATURDAY);
  await openProblems(page, s);
  const panel = page.getByTestId("ai-panel");
  await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
  await panel.getByRole("button", { name: "질문하기" }).click();
  await expect(panel.getByRole("alert")).toContainText("이번 달에 남은 수업일이 없어");
  await expect(panel.locator('[data-role="assistant"]')).toHaveCount(0);
});
