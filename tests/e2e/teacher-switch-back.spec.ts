import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, openFromManageMenu } from "./support/admin";
import { createTeacherAccount, type TestTeacher } from "./support/fixtures";
import { ASSESSMENT_TITLE, expectFailedReloadHandled, expectNewDocument, hydrated, loginStudent, seedSheetCourse, type SheetSeed } from "./support/sheets";

// 이슈 294: 공용 PC에서 앞사람의 세션이 끝난 뒤(또는 로그아웃 뒤) 같은 탭에서 뒤로 가도, 앞 교사·학생의 화면은 보이지 않는다.
const NAME = "가나다앞학생";
const WROTE = "앞 선생님 반 학생만 쓴 글";

/** 지금 화면에 보이는 글자와 입력칸 값. */
const shown = (page: Page) =>
  page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll("input, textarea")].filter((el) => el.getClientRects().length > 0).map((el) => (el as HTMLInputElement).value)].join("\n"));

const menu = (page: Page, name: string) => page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name, exact: true });

async function seed(): Promise<SheetSeed> {
  const seeded = await seedSheetCourse(1);
  const db = createTestDb();
  try {
    const studentId = seeded.students[0].id;
    await db.student.update({ where: { id: studentId }, data: { name: NAME } });
    const now = new Date();
    await db.sheetEntry.create({ data: { templateId: seeded.assessmentId, studentId, status: "submitted", dataJson: { rows: [{ id: "r1", cells: { memo: WROTE } }] }, lastSavedAt: now, submittedAt: now } });
  } finally {
    await db.$disconnect();
  }
  return seeded;
}

/** 강좌 목록을 `open`(탭 또는 「관리」)으로 연다. 화면이 바뀌기 전에 누르면 관리자 홈의 「… 명단」 링크가 먼저 잡혀, 목록의 제목을 기다린다. */
async function openCourses(page: Page, open: () => Promise<void>) {
  await open();
  await expect(page.getByRole("heading", { level: 1, name: "강좌", exact: true })).toBeVisible();
}

/** 교사 A가 메뉴·링크로 옮겨 다니며 명단과 학생 글을 본다(브라우저의 화면 캐시에 쌓인다). */
async function browseAsA(page: Page): Promise<SheetSeed> {
  const a = await seed();
  await loginAsTeacher(page, a.teacher);
  await hydrated(page);
  await openCourses(page, () => menu(page, "강좌").click());
  await page.getByRole("link", { name: / 명단$/ }).click();
  await expect(page.getByText(NAME).first()).toBeVisible();
  await openCourses(page, () => openFromManageMenu(page, "강좌"));
  await page.getByRole("link", { name: /템플릿$/ }).click();
  await page.getByRole("link", { name: `${ASSESSMENT_TITLE} 학생 기록` }).click();
  await page.getByRole("link", { name: /기록 열기$/ }).click();
  await expect.poll(() => shown(page)).toContain(WROTE);
  return a;
}

async function revoke(where: { teacherId: string } | { studentId: string }) {
  const db = createTestDb();
  try {
    await db.session.updateMany({ where, data: { revokedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
}

/** 뒤로 갈 수 있는 만큼 가며 `secrets`가 한 번이라도 보이는지 본다. */
async function goBackAndLook(page: Page, secrets: string[]) {
  // 앞사람의 화면들이 뒤로 갈 곳에 남아 있어야 이 시험이 뜻이 있다.
  expect(await page.evaluate(() => history.length)).toBeGreaterThan(3);
  let visited = 0;
  for (let step = 1; step <= 10; step++) {
    await page.goBack().catch(() => null);
    await page.waitForTimeout(1500); // 캐시에서 되살아난 화면과 뒤이은 새로 읽기까지
    if (page.url() === "about:blank") break;
    visited += 1;
    const text = await shown(page);
    for (const secret of secrets) expect.soft(text, `뒤로 ${step}번, ${page.url()}: ${secret}`).not.toContain(secret);
  }
  expect(visited, "뒤로 간 화면을 하나 이상 봤다").toBeGreaterThan(0);
}

/** 메뉴를 눌러 서버가 돌려보낸 로그인 화면은 앞 화면이 캐시에 있어 문서를 한 번 새로 읽는다. 그 뒤에 입력한다. */
async function moveToLogin(page: Page, teacherId: string) {
  await revoke({ teacherId });
  await expectNewDocument(page, async () => {
    await openFromManageMenu(page, "라이브러리");
    await expect(page).toHaveURL(/\/admin\/login/);
  });
  await hydrated(page);
}

/** 지금 화면(교사 로그인)에서 교사 B가 들어간다. 임시 비밀번호인 교사는 새 비밀번호까지 정한다. */
async function loginAsB(page: Page, b: TestTeacher, invited = false) {
  await hydrated(page);
  await page.getByLabel("이메일").fill(b.email);
  await page.getByLabel("비밀번호", { exact: true }).fill(b.password);
  await page.getByRole("button", { name: "로그인" }).click();
  if (invited) {
    await page.getByLabel("새 비밀번호", { exact: true }).fill("e2e-New-Password-294");
    await page.getByLabel("새 비밀번호 확인").fill("e2e-New-Password-294");
    await page.getByRole("button", { name: "비밀번호 변경" }).click();
  }
  await page.waitForURL(/\/admin$/);
  await hydrated(page);
}

for (const invited of [false, true]) {
  test(`교사 세션이 끝난 뒤 다른 교사가 ${invited ? "비밀번호를 바꾸고" : ""} 들어가 뒤로 간다`, async ({ page }) => {
    const a = await browseAsA(page);
    const b = await createTeacherAccount(invited ? "invited" : "active");
    await moveToLogin(page, a.teacher.id);
    await loginAsB(page, b, invited);
    await goBackAndLook(page, [NAME, WROTE, a.teacher.email]);
  });
}

test("교사 세션이 끝난 뒤 아무도 들어가지 않고 뒤로 간다", async ({ page }) => {
  const a = await browseAsA(page);
  await moveToLogin(page, a.teacher.id);
  await goBackAndLook(page, [NAME, WROTE, a.teacher.email]);
});

test("새로 읽히는 동안에는 입력과 로그인이 잠긴다", async ({ page }) => {
  const a = await browseAsA(page);
  await revoke({ teacherId: a.teacher.id });
  // 느린 망: 새로 읽는 문서가 오지 않는 동안을 204로 만든다(이전 문서가 그대로 남는다). 응답을 붙잡아 두면 Playwright가 그 이동이 끝나기를 기다려 화면을 볼 수 없다.
  let requested = false;
  await page.route("**/admin/login", async (route) => {
    if (route.request().resourceType() !== "document") return route.continue();
    requested = true;
    await route.fulfill({ status: 204 });
  });
  await openFromManageMenu(page, "라이브러리");
  await expect.poll(() => requested, { message: "로그인 화면을 새로 읽지 않았다" }).toBe(true);
  // Chromium의 Playwright는 204 뒤에도 그 이동이 끝나기를 기다려 locator 단언이 화면을 보지 못한다. 문서에서 바로 읽는다.
  const locked = () => page.evaluate(() => ["#email", "#password", "button[type=submit]"].map((selector) => document.querySelector(selector)?.matches(":disabled")));
  await expect.poll(locked, { message: "이메일·비밀번호·로그인이 잠긴다" }).toEqual([true, true, true]);
  // 새 문서에서는 잠기지 않는다
  await page.unroute("**/admin/login");
  await page.reload();
  await expect(page.getByLabel("이메일")).toBeEnabled();
  await expect(page.getByLabel("비밀번호", { exact: true })).toBeEnabled();
});

test("새로 읽기가 실패하면 잠긴 채 안내하고 다시 연결되면 읽는다", async ({ page, browserName }) => {
  const a = await browseAsA(page);
  await revoke({ teacherId: a.teacher.id });
  await expectFailedReloadHandled(page, browserName, "/admin/login", () => openFromManageMenu(page, "라이브러리"), async () => {
    await expect(page.getByLabel("이메일")).toBeDisabled();
    await expect(page.getByRole("button", { name: "로그인" })).toBeDisabled();
  });
  if (browserName !== "chromium") await expect(page.getByLabel("이메일")).toBeEnabled();
});

test("교사가 로그아웃한 뒤 뒤로 간다", async ({ page }) => {
  const a = await browseAsA(page);
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect(page).toHaveURL(/\/admin\/login/);
  await hydrated(page);
  await goBackAndLook(page, [NAME, WROTE, a.teacher.email]);
});

test("교사가 로그아웃한 뒤 다른 교사가 들어가 뒤로 간다", async ({ page }) => {
  const a = await browseAsA(page);
  const b = await createTeacherAccount("active");
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect(page).toHaveURL(/\/admin\/login/);
  await loginAsB(page, b);
  await goBackAndLook(page, [NAME, WROTE, a.teacher.email]);
});

test("학생 세션이 끝난 화면에서 교사가 들어가 뒤로 간다", async ({ page }) => {
  const a = await seed();
  const student = a.students[0];
  const b = await createTeacherAccount("active");
  await loginStudent(page, student.code, a.courseId);
  await menu(page, "수행평가").click();
  await page.getByRole("link", { name: new RegExp(ASSESSMENT_TITLE) }).click();
  await expect.poll(() => shown(page)).toContain(WROTE);
  await revoke({ studentId: student.id });
  await menu(page, "강좌 홈").click();
  await expect(page).toHaveURL(/\/login/);
  await hydrated(page);
  await page.getByRole("navigation", { name: "로그인 종류" }).getByRole("link", { name: "교사" }).click();
  await expect(page).toHaveURL(/\/admin\/login/);
  await loginAsB(page, b);
  await goBackAndLook(page, [NAME, WROTE]);
});
