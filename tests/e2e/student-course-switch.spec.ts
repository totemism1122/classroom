import { readFileSync } from "node:fs";
import { expect, test, type Page, type Route } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { addStudentsTo, createCourseFor } from "./support/fixtures";
import { expectSaved, loginStudent, openGrid, pendingKeys, saveState, seedSheetCourse, type SheetSeed } from "./support/sheets";

// 이슈 299(ADR 0038 3·6절): 묶인 학생의 과목 바꾸기. iPad(1024×768)·크롬북(1366×768) 모두에서 돈다.
const WIDTHS = [375, 768, 1024, 1366];
const picker = (page: Page) => page.getByRole("button", { name: "과목 바꾸기" });
const menu = (page: Page) => page.getByRole("menu", { name: "과목 바꾸기" });
/** 목록을 열고 그 과목을 누른다. */
async function switchTo(page: Page, subject: string): Promise<void> {
  await picker(page).click();
  await menu(page).getByRole("menuitem", { name: new RegExp(subject) }).click();
}
const dialogs = (page: Page) => {
  const messages: string[] = [];
  page.on("dialog", (dialog) => {
    messages.push(dialog.message());
    void dialog.dismiss();
  });
  return messages;
};
/** 과목을 바꾸려 하고, 이어 로그아웃하려 한다. 둘 다 `expected`를 묻고 그만두면 그 자리에 남는다. */
async function expectAsksBeforeLeaving(page: Page, subject: string, expected: string): Promise<void> {
  const messages = dialogs(page);
  const url = page.url();
  await switchTo(page, subject);
  await expect.poll(() => messages.length, { timeout: 20_000 }).toBe(1);
  await expect(picker(page)).toBeEnabled();
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect.poll(() => messages.length, { timeout: 20_000 }).toBe(2);
  expect(messages[0]).toContain(expected);
  expect(messages[0]).toContain("과목을 바꿀까요?");
  expect(messages[1]).toContain(expected);
  expect(messages[1]).toContain("로그아웃할까요?");
  expect(page.url()).toBe(url);
}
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
    expect((await picker(page).boundingBox())!.height, `선택 단추 높이, 폭 ${width}`).toBeGreaterThanOrEqual(44);
    if (width < 768) {
      const menuButton = (await page.getByRole("button", { name: "메뉴", exact: true }).boundingBox())!;
      expect(menuButton.height, "「메뉴」는 한 줄").toBe(44);
      expect(menuButton.width, "「메뉴」는 눌리지 않는다").toBeGreaterThanOrEqual(64);
    }
    // 숨기면 역할로는 다시 못 찾으므로 선택자로 잡는다
    const select = page.locator('button[aria-label="과목 바꾸기"]');
    await select.evaluate((el) => (el.style.display = "none"));
    expect(await positions(), `자리, 폭 ${width}`).toEqual(shown);
    await select.evaluate((el) => (el.style.display = ""));
  }

  const other = await context.newPage();
  await other.goto(`/courses/${seed.courseId}`);
  await expect(title(other, math)).toBeVisible();

  await page.getByRole("link", { name: "강좌 홈" }).click();
  await expect(title(page, math)).toBeVisible();
  await switchTo(page, science.subject);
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
  const { seed, student, math, science } = await seedLinked();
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
  await switchTo(page, science.subject);
  await expect.poll(() => messages).toHaveLength(1);
  expect(messages[0]).toContain("아직 서버에 보내지 못한 내용");
  expect(messages[0]).toContain("과목을 바꿀까요?");
  await expect(page).toHaveURL(new RegExp(`/courses/${seed.courseId}/assessment/`));
  await expect(picker(page)).toBeEnabled();

  page.once("dialog", (dialog) => void dialog.accept());
  await switchTo(page, science.subject);
  await page.waitForURL(`**/courses/${science.id}?notice=switched`);
  expect((await pendingKeys(page)).some((key) => key.startsWith(student.id))).toBe(true);

  await page.unroute(writes);
  await switchTo(page, math);
  await page.waitForURL(`**/courses/${seed.courseId}?notice=switched`);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await expectSaved(page);
  await expect(page.getByLabel("1번째 행 이름", { exact: true })).toHaveValue("보내지 못한 글");
  await expect.poll(async () => (await pendingKeys(page)).length).toBe(0);
});

// 둘이 겹치면 로그아웃이 204인데 다른 과목의 세션이 남을 수 있다(한 탭 안에서는 잠근다).
test("바꾸는 중에는 로그아웃을, 로그아웃 중에는 과목 바꾸기를 잠근다", async ({ page }) => {
  const { seed, student, science } = await seedLinked();
  await loginStudent(page, student.code, seed.courseId);
  const logout = page.getByRole("button", { name: "로그아웃" });
  /** 요청을 붙잡아 두고, 놓아 주는 함수를 돌려준다. */
  const holdRequest = async (url: string, then: (route: Route) => Promise<void>) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route(url, async (route) => {
      await gate;
      await then(route);
    });
    return () => release();
  };

  const failLogout = await holdRequest("**/api/auth/logout", (route) => route.fulfill({ status: 503, body: "{}" }));
  await logout.click();
  await expect(picker(page)).toBeDisabled();
  failLogout();
  await expect(picker(page)).toBeEnabled();
  await expect(logout).toBeEnabled();

  const finishSwitch = await holdRequest("**/api/me/course", (route) => route.continue());
  await switchTo(page, science.subject);
  await expect(logout).toBeDisabled();
  finishSwitch();
  await page.waitForURL(`**/courses/${science.id}?notice=switched`);
  await expect(logout).toBeEnabled();
});

test("과목 목록은 키보드와 바깥 누르기로 다루고, 지금 과목을 표시한다", async ({ page }) => {
  const { seed, student, math, science } = await seedLinked();
  await loginStudent(page, student.code, seed.courseId);
  await picker(page).focus();
  await page.keyboard.press("ArrowDown");
  const items = menu(page).getByRole("menuitem");
  await expect(items).toHaveCount(2);
  await expect(items.filter({ hasText: math })).toHaveAttribute("aria-current", "true");
  for (const item of await items.all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(items.filter({ hasText: science.subject })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.filter({ hasText: math })).toBeFocused();
  await page.keyboard.press("Enter"); // 지금 과목은 바꾸지 않고 닫는다
  await expect(menu(page)).toHaveCount(0);
  await expect(picker(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(picker(page)).toBeFocused();
  await picker(page).click();
  await page.getByRole("heading", { level: 1 }).click();
  await expect(menu(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/courses/${seed.courseId}$`));
});

test("연결이 안 되거나 서버가 실패하면 그 자리에 두고 알린다", async ({ page }) => {
  const { seed, student, science } = await seedLinked();
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.evaluate(() => Object.assign(window, { stayed: true }));
  const messages = dialogs(page);
  for (const fail of [(route: Route) => route.abort("internetdisconnected"), (route: Route) => route.fulfill({ status: 503, body: "{}" })]) {
    await page.route("**/api/me/course", fail);
    const before = messages.length;
    await switchTo(page, science.subject);
    await expect.poll(() => messages.length).toBe(before + 1);
    expect(messages.at(-1)).toContain("과목을 바꾸지 못했습니다");
    await expect(picker(page)).toBeEnabled();
    expect(await page.evaluate(() => "stayed" in window), "새로 고치지 않는다").toBe(true);
    await page.unroute("**/api/me/course");
  }
});

test("기기에 쓰지 못한 글은 「이 기기에 있다」고 하지 않고 바꾸기·로그아웃 앞에서 묻는다", async ({ page }) => {
  const { seed, student, science } = await seedLinked();
  await page.addInitScript(() => {
    IDBObjectStore.prototype.put = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.route(
    (url) => url.pathname.startsWith(`/api/courses/${seed.courseId}/`) && /\/entr(y|ies)(\/|$)/.test(url.pathname),
    (route) => (route.request().method() === "GET" ? route.continue() : route.abort("connectionrefused")),
  );
  await page.getByLabel("1번째 행 이름", { exact: true }).fill("기기에 못 두는 글");
  await page.getByLabel("1번째 행 점수", { exact: true }).focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await expectAsksBeforeLeaving(page, science.subject, "이 기기에 보관하지 못했을 수 있습니다");
});

test("올리는 중인 사진이 있으면 바꾸기·로그아웃 앞에서 묻는다", async ({ page }) => {
  const { seed, student, science } = await seedLinked();
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.route("**/attachments**", () => {}); // 올리기가 끝나지 않는다
  await page.getByRole("button", { name: /1번째 행 사진 \(사진 창 열기\)/ }).click();
  await page.getByTestId("photo-pick-input").setInputFiles({ name: "a.png", mimeType: "image/png", buffer: readFileSync("tests/fixtures/files/sample.png") });
  await page.getByTestId("photo-dialog").getByRole("button", { name: "완료" }).click();
  await expectAsksBeforeLeaving(page, science.subject, "사진을 올리는 중입니다");
});

test("묶인 학생의 「로그인되어 있습니다」 안내에는 과목 이름이 함께 나온다", async ({ page }) => {
  const { seed, student, math } = await seedLinked();
  await loginStudent(page, student.code, seed.courseId);
  await page.goto("/login");
  await page.waitForURL(`**/courses/${seed.courseId}?notice=signed-in`);
  await expect(page.getByRole("region", { name: "안내", exact: true })).toContainText(new RegExp(`${math} .*반 ${student.number}번 학생으로 로그인되어 있습니다`));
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
