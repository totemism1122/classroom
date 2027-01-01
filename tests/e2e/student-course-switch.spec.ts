import { readFileSync } from "node:fs";
import { expect, test, type Page, type Route } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { addStudentsTo, createCourseFor } from "./support/fixtures";
import { closeTabToday, expectSaved, loginStudent, openGrid, pendingKeys, saveState, seedSheetCourse, type SheetSeed } from "./support/sheets";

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
async function seedLinked(extraSubject?: string) {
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
    const members = [[student.id, math.id], [other.id, science.id]];
    if (extraSubject) {
      const extra = await createCourseFor(math.teacherId, math.schoolYearId, { subject: extraSubject, classNo: 3 });
      await addStudentsTo(extra.id, [student.number]);
      members.push([(await db.student.findFirstOrThrow({ where: { courseId: extra.id } })).id, extra.id]);
    }
    for (const [studentId, courseId] of members) {
      await db.studentLinkMember.create({ data: { ...owner, linkId: link.id, studentId, courseId } });
    }
    return { seed, student, math: math.subject, science };
  } finally {
    await db.$disconnect();
  }
}

test("묶인 학생은 상단에서 과목을 바꾸고, 다른 탭도 옮겨 가며, 뒤로 가도 앞 과목 화면이 없다", async ({ page, context }) => {
  const { seed, student, math, science } = await seedLinked();
  await closeTabToday(seed.courseId, "portfolio"); // 앞 과목에만 닫힘 표시가 있게 한다
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await expect(page.getByTestId("tab-lock")).toHaveCount(1);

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
    const logout = (await page.getByRole("button", { name: "로그아웃" }).boundingBox())!;
    expect(Math.min(logout.width, logout.height), `로그아웃은 눌리지 않는다, 폭 ${width}`).toBeGreaterThanOrEqual(44);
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
  await expect(page.getByTestId("tab-lock"), "앞 과목의 표시가 남지 않는다").toHaveCount(0);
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
  await page.getByRole("heading", { level: 1 }).click({ position: { x: 5, y: 5 } }); // 가운데는 펼친 목록에 가릴 수 있다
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

/** 표의 저장 요청(첫 저장은 templates/:id/entry) */
const entryWrites = (courseId: string) => (url: URL) => url.pathname.startsWith(`/api/courses/${courseId}/`) && /\/entr(y|ies)(\/|$)/.test(url.pathname);

// 응답 없이 멈춘 요청: 마지막 전송이 시간 안에 끝나지 않는다. 기기에도 두지 못했으면 그렇게 말해야 한다.
for (const [name, breakStore] of [
  ["기기에 쓰지 못하고", () => void (IDBObjectStore.prototype.put = () => { throw new DOMException("full", "QuotaExceededError"); })],
  ["기기 보관소가 열리지 않고 멈추고", () => void (IDBFactory.prototype.open = () => ({}) as IDBOpenDBRequest)],
] as const) {
  test(`${name} 저장 요청도 멈추면, 「돌아오면 보낸다」고 하지 않고 바꾸기·로그아웃 앞에서 묻는다`, async ({ page }) => {
    test.setTimeout(90_000);
    const { seed, student, science } = await seedLinked();
    await page.addInitScript(breakStore);
    await loginStudent(page, student.code, seed.courseId);
    await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
    let held = 0;
    await page.route(entryWrites(seed.courseId), (route) => (route.request().method() === "GET" ? route.continue() : void held++));
    await page.getByLabel("1번째 행 이름", { exact: true }).fill("멈춘 저장의 글");
    await page.getByLabel("1번째 행 점수", { exact: true }).focus();
    await expect.poll(() => held, { timeout: 20_000 }).toBeGreaterThan(0); // 자동 저장이 나갔고, 기기 쓰기는 이미 실패했다
    await expectAsksBeforeLeaving(page, science.subject, "이 기기에 보관하지 못했을 수 있습니다");
  });
}

test("세 과목이고 이름이 길어도 목록의 항목은 표 머리글에 가리지 않는다", async ({ page }) => {
  const long = "힣아주긴과목이름의사회문화탐구"; // 이름 순 맨 뒤. 시험마다 교사가 새로라 고정해도 겹치지 않고, 폭이 늘 같다
  const { seed, student } = await seedLinked(long);
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  const items = menu(page).getByRole("menuitem");
  const center = async (i: number) => {
    const box = (await items.nth(i).boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  /** 항목 높이의 여러 지점이 모두 그 항목에 닿는다(가운데 한 점은 머리글 사이로 빠질 수 있다). */
  const uncovered = (i: number) =>
    items.nth(i).evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [0.1, 0.3, 0.5, 0.7, 0.9].every((at) => el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height * at)));
    });
  const sheet = page.getByTestId("sheet-scroll");
  /** 표 머리글이 상단 바로 아래(목록이 펼쳐지는 자리)에 오게 민다. */
  const headerUnderMenu = async (width: number) => {
    await page.setViewportSize({ width, height: 420 });
    await sheet.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 90));
  };
  for (const width of [...WIDTHS].reverse()) {
    await headerUnderMenu(width);
    await picker(page).click();
    await expect(items).toHaveCount(3);
    for (let i = 0; i < 3; i++) {
      expect(await uncovered(i), `항목 ${i + 1}, 폭 ${width}`).toBe(true);
    }
    const table = (await sheet.boundingBox())!;
    if (width >= 768) expect((await center(2)).y, `셋째 항목이 표 위에 겹친다(시험이 비지 않게), 폭 ${width}`).toBeGreaterThan(table.y);
    await page.keyboard.press("Escape");
  }
  await headerUnderMenu(768);
  await picker(page).click();
  const last = await center(2);
  await page.mouse.click(last.x, last.y);
  await page.waitForURL(/notice=switched/);
  await expect(title(page, long)).toBeVisible();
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

test("긴 과목 이름은 목록에서 한 줄이고, 폭 375에서도 목록이 화면 안이다. 단추의 초점 테두리는 안쪽이다", async ({ page, browserName }) => {
  const { seed, student } = await seedLinked("통합과학탐구실험");
  await loginStudent(page, student.code, seed.courseId);
  const tabKey = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
  await page.keyboard.press(tabKey); // 본문으로 건너뛰기
  await page.keyboard.press(tabKey);
  await expect(picker(page)).toBeFocused();
  expect(parseFloat(await picker(page).evaluate((el) => getComputedStyle(el).outlineOffset))).toBeLessThan(0);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 700 });
    await picker(page).click();
    const item = menu(page).getByRole("menuitem", { name: /통합과학탐구실험/ });
    expect((await item.boundingBox())!.height, `한 줄, 폭 ${width}`).toBe(44);
    await expect(menu(page)).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
  }
});
