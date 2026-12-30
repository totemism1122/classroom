import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { addStudentsTo, createCourseFor } from "./support/fixtures";
import { expectSaved, loginStudent, openGrid, pendingKeys, saveState, seedSheetCourse, type SheetSeed } from "./support/sheets";

// 이슈 299(ADR 0038 3·6절): 묶인 학생의 과목 바꾸기. iPad(1024×768)·크롬북(1366×768) 모두에서 돈다.
const WIDTHS = [375, 768, 1024, 1366];
const picker = (page: Page) => page.getByRole("combobox", { name: "과목 바꾸기" });
const title = (page: Page, subject: string) => page.getByRole("banner").locator("p").filter({ hasText: new RegExp(`${subject} .*반`) }); // 과목 선택의 항목은 빼고 제목만

/** 수학(표가 있는 강좌)과 과학을 만들고 두 과목의 학생 1번을 묶는다. */
async function seedLinked() {
  const seed: SheetSeed = await seedSheetCourse(1);
  const student = seed.students[0];
  const db = createTestDb();
  try {
    const math = await db.course.findUniqueOrThrow({ where: { id: seed.courseId } });
    const science = await createCourseFor(math.teacherId, math.schoolYearId, { subject: `과학${crypto.randomUUID().slice(0, 4)}`, classNo: 2 });
    await addStudentsTo(science.id, [student.number]);
    const other = await db.student.findFirstOrThrow({ where: { courseId: science.id } });
    const owner = { teacherId: math.teacherId, schoolYearId: math.schoolYearId };
    const link = await db.studentLink.create({ data: owner });
    for (const [studentId, courseId] of [[student.id, math.id], [other.id, science.id]]) {
      await db.studentLinkMember.create({ data: { ...owner, linkId: link.id, studentId, courseId } });
    }
    return { seed, student, math: math.subject, science };
  } finally {
    await db.$disconnect();
  }
}

test("묶인 학생은 상단에서 과목을 바꾸고, 다른 탭도 옮겨 가며, 뒤로 가도 앞 과목 화면이 없다", async ({ page, context }) => {
  const { seed, student, math, science } = await seedLinked();
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 700 });
    await expect(picker(page)).toBeInViewport();
    expect((await page.getByRole("banner").boundingBox())!.height, `상단 높이, 폭 ${width}`).toBe(48);
    const positions = async () =>
      Promise.all(
        [page.getByRole("heading", { level: 1 }), page.getByRole("button", { name: "제출" }), page.getByTestId("sheet-scroll")].map(async (l) => (await l.boundingBox())!.y),
      );
    const shown = await positions();
    // 숨기면 역할로는 다시 못 찾으므로 선택자로 잡는다
    const select = page.locator('select[aria-label="과목 바꾸기"]');
    await select.evaluate((el) => (el.style.display = "none"));
    expect(await positions(), `자리, 폭 ${width}`).toEqual(shown);
    await select.evaluate((el) => (el.style.display = ""));
  }

  const other = await context.newPage();
  await other.goto(`/courses/${seed.courseId}`);
  await expect(title(other, math)).toBeVisible();

  await page.getByRole("link", { name: "강좌 홈" }).click();
  await expect(title(page, math)).toBeVisible();
  await picker(page).selectOption(science.id);
  await page.waitForURL(`**/courses/${science.id}?notice=switched`);
  await expect(page.getByText("과목을 바꿨습니다.")).toBeVisible();
  await expect(title(page, science.subject)).toBeVisible();
  await other.waitForURL(`**/courses/${science.id}?notice=switched`);

  await page.goBack();
  await page.waitForLoadState("load");
  await expect(title(page, science.subject)).toBeVisible();
  await expect(title(page, math)).toHaveCount(0);
});

test("보내지 못한 글이 있으면 묻고, 바꾼 뒤에도 기기에 남아 돌아오면 보낸다", async ({ page }) => {
  const { seed, student, science } = await seedLinked();
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  const writes = (url: URL) => url.pathname.startsWith(`/api/courses/${seed.courseId}/`) && /\/entr(y|ies)(\/|$)/.test(url.pathname); // 첫 저장은 templates/:id/entry
  await page.route(writes, (route) => (route.request().method() === "GET" ? route.continue() : route.abort("connectionrefused")));
  await page.getByLabel("1번째 행 이름", { exact: true }).fill("보내지 못한 글");
  await page.getByLabel("1번째 행 점수", { exact: true }).focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });

  const messages: string[] = [];
  page.once("dialog", (dialog) => {
    messages.push(dialog.message());
    void dialog.dismiss();
  });
  await picker(page).selectOption(science.id);
  await expect.poll(() => messages).toHaveLength(1);
  expect(messages[0]).toContain("아직 서버에 보내지 못한 내용");
  expect(messages[0]).toContain("과목을 바꿀까요?");
  await expect(page).toHaveURL(new RegExp(`/courses/${seed.courseId}/assessment/`));
  await expect(picker(page)).toBeEnabled();

  page.once("dialog", (dialog) => void dialog.accept());
  await picker(page).selectOption(science.id);
  await page.waitForURL(`**/courses/${science.id}?notice=switched`);
  expect((await pendingKeys(page)).some((key) => key.startsWith(student.id))).toBe(true);

  await page.unroute(writes);
  await picker(page).selectOption(seed.courseId);
  await page.waitForURL(`**/courses/${seed.courseId}?notice=switched`);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await expectSaved(page);
  await expect(page.getByLabel("1번째 행 이름", { exact: true })).toHaveValue("보내지 못한 글");
  await expect.poll(async () => (await pendingKeys(page)).length).toBe(0);
});

test("묶이지 않은 학생에게는 과목 선택이 없다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(page.getByTestId("student-badge")).toBeVisible();
  await expect(picker(page)).toHaveCount(0);
});

test("다른 과목이 평가 중이면 AI 질문 창이 입력 전에 알린다", async ({ page }) => {
  const { seed, student, science } = await seedLinked();
  const db = createTestDb();
  try {
    const unit = await db.unit.create({ data: { courseId: seed.courseId, chapter: "1", section: "1-1", title: "소단원", sort: 1 } });
    await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "x + 1 = 3", published: true } });
    await db.aiSettings.create({ data: { courseId: seed.courseId, enabled: true } });
    await db.manualOpen.create({ data: { courseId: science.id, tab: "assessment", untilAt: new Date(Date.now() + 3600_000) } });
  } finally {
    await db.$disconnect();
  }
  await loginStudent(page, student.code, seed.courseId);
  await page.goto(`/courses/${seed.courseId}/problems`);
  await expect(page.getByTestId("ai-assessment-blocked")).toHaveText("다른 과목의 수행평가 시간이라 질문할 수 없습니다.");
  await expect(page.getByRole("button", { name: "질문하기" })).toBeDisabled();
});
