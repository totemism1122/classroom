import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { expectFailedReloadHandled, expectNewDocument, expectSaved, hydrated, loginStudent, seedSheetCourse, ASSESSMENT_TITLE } from "./support/sheets";

// 이슈 292: 로그아웃 없이 세션이 끝난 뒤 같은 탭에서 다른 학생이 로그인하고 뒤로 가도, 전 학생의 이름·글은 보이지 않는다(공용 기기).
const A = "가나다전학생";
const B = "라마바다음학생";
const WROTE = "전 학생만 쓴 글";

/** 지금 화면에 보이는 글자와 입력칸 값. */
const shown = (page: Page) =>
  page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll("input, textarea")].filter((el) => el.getClientRects().length > 0).map((el) => (el as HTMLInputElement).value)].join("\n"));

async function prepare(page: Page) {
  const seed = await seedSheetCourse(2);
  const db = createTestDb();
  try {
    await db.student.update({ where: { id: seed.students[0].id }, data: { name: A } });
    await db.student.update({ where: { id: seed.students[1].id }, data: { name: B } });
  } finally {
    await db.$disconnect();
  }
  // A가 메뉴로 옮겨 다니며(브라우저의 화면 캐시에 쌓인다) 표에 글을 쓴다
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "수행평가" }).click();
  await page.getByRole("link", { name: new RegExp(ASSESSMENT_TITLE) }).click();
  const cell = page.getByLabel("1번째 행 이름", { exact: true });
  await expect(cell).toBeEnabled();
  await cell.fill(WROTE);
  await cell.blur();
  await expectSaved(page);
  // 한 번 나갔다가 다시 들어와, 서버가 그 글을 담아 그린 화면도 캐시에 남긴다
  await page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "강좌 홈" }).click();
  await page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "수행평가" }).click();
  await page.getByRole("link", { name: new RegExp(ASSESSMENT_TITLE) }).click();
  await expect(cell).toHaveValue(WROTE);
  expect(await shown(page)).toContain(A);
  return seed;
}

async function endSessions(studentId: string) {
  const db = createTestDb();
  try {
    await db.session.updateMany({ where: { studentId }, data: { revokedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
}

/** 같은 기기를 다음 시간에 쓰는 다른 반 학생. */
async function otherClassStudent() {
  const other = await seedSheetCourse(1);
  return { courseId: other.courseId, code: other.students[0].code };
}

/** 뒤로 갈 수 있는 만큼 가며 A의 것이 한 번이라도 보이는지 본다. */
async function goBackAndLook(page: Page) {
  // 전 학생의 화면들이 뒤로 갈 곳에 남아 있어야 이 시험이 뜻이 있다. 막힌 뒤에는 서버가 다른 곳으로 돌려보내 주소로는 알 수 없다.
  expect(await page.evaluate(() => history.length)).toBeGreaterThan(3);
  let visited = 0;
  for (let step = 1; step <= 6; step++) {
    await page.goBack().catch(() => null);
    await page.waitForTimeout(1500); // 캐시에서 되살아난 화면과 뒤이은 새로 읽기까지
    if (page.url() === "about:blank") break;
    visited += 1;
    const text = await shown(page);
    expect.soft(text, `뒤로 ${step}번, ${page.url()}: 전 학생 이름`).not.toContain(A);
    expect.soft(text, `뒤로 ${step}번, ${page.url()}: 전 학생 글`).not.toContain(WROTE);
  }
  expect(visited, "뒤로 간 화면을 하나 이상 봤다").toBeGreaterThan(0);
}

/** 지금 화면(로그인)에서 B가 들어간 뒤 뒤로 간다. */
async function loginBThenGoBack(page: Page, code: string, courseId: string) {
  await page.getByLabel("개별 코드").fill(code);
  await page.waitForURL(`**/courses/${courseId}`);
  await hydrated(page);
  await goBackAndLook(page);
}

/** A의 세션을 끝내고 로그인 화면에 온다. 메뉴를 누르면 서버가 화면 안 이동으로 돌려보내고, 안내의 링크는 문서를 새로 읽는다. */
async function endAndMoveToLogin(page: Page, studentId: string, way: "menu" | "link") {
  await endSessions(studentId);
  await expectNewDocument(page, async () => {
    if (way === "menu") await page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "강좌 홈" }).click();
    else {
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.getByTestId("login-ended").getByRole("link", { name: "로그인 화면으로" }).click();
    }
    await expect(page).toHaveURL(/\/login/);
  });
  await hydrated(page);
}

const WAYS = [
  ["menu", "메뉴로 옮김"],
  ["link", "안내를 눌러 옮김"],
] as const;

for (const [way, label] of WAYS) {
  test(`세션이 끝난 뒤 아무도 들어가지 않고 뒤로 간다(${label})`, async ({ page }) => {
    const seed = await prepare(page);
    await endAndMoveToLogin(page, seed.students[0].id, way);
    await goBackAndLook(page);
  });

  test(`세션이 끝난 뒤 같은 반 학생이 들어가 뒤로 간다(${label})`, async ({ page }) => {
    const seed = await prepare(page);
    await endAndMoveToLogin(page, seed.students[0].id, way);
    await loginBThenGoBack(page, seed.students[1].code, seed.courseId);
  });

  // 반이 다르면 주소의 강좌가 달라, B가 새로 읽은 화면이 A의 화면 캐시를 덮어쓰지 않아 이름까지 남았다
  test(`세션이 끝난 뒤 다른 반 학생이 들어가 뒤로 간다(${label})`, async ({ page }) => {
    const seed = await prepare(page);
    const next = await otherClassStudent();
    await endAndMoveToLogin(page, seed.students[0].id, way);
    await loginBThenGoBack(page, next.code, next.courseId);
  });
}

test("로그아웃한 뒤 아무도 들어가지 않고 뒤로 간다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect(page).toHaveURL(/\/login/);
  await hydrated(page);
  await goBackAndLook(page);
});

test("「내가 아니에요」를 누른 뒤 뒤로 간다", async ({ page }) => {
  await prepare(page);
  // 로그인한 채 화면 안 이동으로 로그인 화면에 가면 서버가 "로그인되어 있습니다" 안내가 있는 강좌 홈으로 돌려보낸다(화면 캐시는 남는다)
  await page.evaluate(() => (window as unknown as { next: { router: { push(href: string): void } } }).next.router.push("/login"));
  await page.getByRole("button", { name: "내가 아니에요" }).click();
  await expect(page).toHaveURL(/\/login/);
  await hydrated(page);
  await goBackAndLook(page);
});

test("새로 읽기가 실패하면 확인 중에 멈춘 채 안내하고 다시 연결되면 읽는다", async ({ page, browserName }) => {
  const seed = await prepare(page);
  await endSessions(seed.students[0].id);
  const move = () => page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "강좌 홈" }).click();
  await expectFailedReloadHandled(page, browserName, "/login", move, async () => {
    await expect(page.getByLabel("개별 코드")).toBeHidden();
    await expect(page.getByRole("button", { name: "다른 학생으로 로그인" })).toBeDisabled();
  });
  if (browserName !== "chromium") await expect(page.getByLabel("개별 코드")).toBeVisible();
});

// Playwright에서는 뒤로·앞으로 가기 캐시(bfcache)가 꺼져 있어 여기서는 보지 못한다. 문서를 새로 읽어 화면 캐시가 빈 뒤의 뒤로 가기만 본다.
test("주소창으로 로그인 화면을 새로 연 뒤 다른 학생이 들어가 뒤로 간다", async ({ page }) => {
  const seed = await prepare(page);
  await endSessions(seed.students[0].id);
  await page.goto("/login");
  await hydrated(page);
  await loginBThenGoBack(page, seed.students[1].code, seed.courseId);
});

// 로그인 화면이 캐시를 버리려 새로 읽혀도 이 기기 기억의 자동 로그인은 그대로다
test("세션이 끝나 메뉴로 로그인 화면에 오면 기억한 기기는 다시 들어간다", async ({ page }) => {
  const seed = await seedSheetCourse(1);
  const db = createTestDb();
  try {
    await db.course.update({ where: { id: seed.courseId }, data: { rememberEnabled: true } });
  } finally {
    await db.$disconnect();
  }
  await page.goto("/login");
  await page.getByLabel("이 기기 기억").check();
  await page.getByLabel("개별 코드").fill(seed.students[0].code);
  await page.waitForURL(`**/courses/${seed.courseId}`);
  await hydrated(page);
  await endSessions(seed.students[0].id);
  await page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "수행평가" }).click();
  await expect(page).toHaveURL(`/courses/${seed.courseId}?notice=auto-login`);
  await expect(page.getByRole("button", { name: "내가 아니에요" })).toBeVisible();
});
