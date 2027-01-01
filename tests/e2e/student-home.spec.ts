import { expect, test, type Page, type Route } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { closeTabToday, loginStudent, reopenTabToday } from "./support/sheets";

// 학생 홈(이슈 339, ADR 0040 3·5절): 세 묶음과 「지금 할 것」. iPad(1024×768)·크롬북(1366×768) 모두에서 돈다.
// 마감·연장은 실제 시각에서 멀리 떨어뜨려(일 단위) 시험이 도는 시각에 기대지 않는다.

test.use({ serviceWorkers: "block" });

const YEAR = 2088;
const ACCESS = "**/api/courses/*/access";
const DAY = 24 * 3600_000;
const days = (n: number) => new Date(Date.now() + n * DAY);
const LONG_TITLE = "아주아주긴제목은띄어쓰기없이이어져도칸을넓히지않고줄을바꿔야합니다아주아주긴제목은띄어쓰기없이이어져도칸을넓히지않고줄을바꿔야합니다";

const schema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "name", label: "이름", type: "text", required: true },
    { key: "memo", label: "소감", type: "long_text" },
  ],
};
const portfolioSchema = { version: 1, mode: "portfolio", layout: "rows", rowMode: "growable", columns: [{ key: "book", label: "책", type: "text" }] };

type Student = { id: string; number: number; code: string };
type Seed = { teacherId: string; schoolYearId: string; courseId: string; students: Student[]; ids: Record<string, string> };

/** 강좌 하나와 학생 `count`명. */
async function seedCourse(count = 1): Promise<Seed> {
  const teacher = await createTeacherAccount("active");
  const schoolYearId = await ensureSchoolYear(YEAR);
  const course = await createCourseFor(teacher.id, schoolYearId);
  const made = await addStudentsTo(course.id, Array.from({ length: count }, (_, i) => i + 1));
  const db = createTestDb();
  try {
    const rows = await db.student.findMany({ where: { courseId: course.id }, select: { id: true, number: true } });
    return { teacherId: teacher.id, schoolYearId, courseId: course.id, students: made.map((m) => ({ ...m, id: rows.find((r) => r.number === m.number)!.id })), ids: {} };
  } finally {
    await db.$disconnect();
  }
}

async function addTemplate(courseId: string, title: string, options: { dueAt?: Date; published?: boolean; portfolio?: boolean } = {}): Promise<string> {
  const db = createTestDb();
  try {
    const template = await db.sheetTemplate.create({
      data: { courseId, title, mode: options.portfolio ? "portfolio" : "assessment", schemaJson: options.portfolio ? portfolioSchema : schema, published: options.published ?? true, dueAt: options.dueAt ?? null },
    });
    return template.id;
  } finally {
    await db.$disconnect();
  }
}

async function addEntry(templateId: string, studentId: string, status: "draft" | "submitted", rows: { id: string; cells: Record<string, string> }[] = []) {
  const db = createTestDb();
  try {
    await db.sheetEntry.create({ data: { templateId, studentId, status, dataJson: { rows }, submittedAt: status === "submitted" ? new Date() : null, lastSavedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
}

async function addMaterial(courseId: string, title: string, options: { updatedAt?: Date; published?: boolean } = {}): Promise<string> {
  const db = createTestDb();
  try {
    const at = options.updatedAt ?? days(-1);
    return (await db.material.create({ data: { courseId, category: "document", title, published: options.published ?? true, createdAt: at, updatedAt: at } })).id;
  } finally {
    await db.$disconnect();
  }
}

const group = (page: Page, name: string) => page.getByRole("region", { name });
const todoLinks = (page: Page) => group(page, "지금 할 것").getByRole("link");
const current = (page: Page) => page.getByTestId("home-todo");

test("세 묶음: 낼 것은 마감 순서(내가 낸 것은 빠지고 남이 낸 것은 영향이 없다), 새 글은 7일 안 공개 5개, 공개 전의 것은 어디에도 없다", async ({ page }) => {
  const seed = await seedCourse(2);
  const [me, other] = seed.students;
  const soon = await addTemplate(seed.courseId, "내일 마감 보고서", { dueAt: days(1) });
  const later = await addTemplate(seed.courseId, "사흘 뒤 마감 보고서", { dueAt: days(3) });
  await addTemplate(seed.courseId, "마감 없는 보고서");
  const done = await addTemplate(seed.courseId, "이미 낸 보고서", { dueAt: days(2) });
  await addTemplate(seed.courseId, "마감 지난 보고서", { dueAt: days(-1) });
  await addTemplate(seed.courseId, "공개 전 과제 비밀", { published: false });
  await addTemplate(seed.courseId, "쌓아 가는 기록", { portfolio: true });
  await addEntry(done, me.id, "submitted");
  await addEntry(soon, other.id, "submitted"); // 남의 제출
  for (let n = 1; n <= 6; n++) await addMaterial(seed.courseId, `새 자료 ${n}`, { updatedAt: days(-n) });
  await addMaterial(seed.courseId, "여드레 전 자료", { updatedAt: days(-8) });
  await addMaterial(seed.courseId, "공개 전 자료 비밀", { published: false });

  await loginStudent(page, me.code, seed.courseId);
  await expect(todoLinks(page)).toHaveText([/내일 마감 보고서/, /사흘 뒤 마감 보고서/, /마감 없는 보고서/]);
  await expect(current(page).getByRole("heading", { name: "내일 마감 보고서" })).toBeVisible();
  await expect(current(page)).toContainText("필수 칸을 채운 행 0 / 2");
  await expect(current(page).getByTestId("deadline")).toContainText("남은 시간");
  await expect(current(page).getByRole("link", { name: "쓰기 시작" })).toHaveAttribute("href", `/courses/${seed.courseId}/assessment/${soon}`);
  await expect(todoLinks(page).nth(1)).toHaveAttribute("href", `/courses/${seed.courseId}/assessment/${later}`);
  await expect(group(page, "새로 올라온 것").getByRole("link")).toHaveText([1, 2, 3, 4, 5].map((n) => new RegExp(`새 자료 ${n}`)));
  await expect(group(page, "다음에 열리는 것")).toHaveCount(0); // 빈 묶음은 그리지 않는다
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  for (const hidden of ["비밀", "여드레 전 자료", "이미 낸 보고서", "마감 지난 보고서", "쌓아 가는 기록"]) await expect(page.locator("body")).not.toContainText(hidden);

  await current(page).getByRole("link", { name: "쓰기 시작" }).click();
  await page.waitForURL(`**/courses/${seed.courseId}/assessment/${soon}`);
});

test("작성 중이면 「이어서 쓰기」와 채운 행 수를 보이고, 마감을 지난 과제는 연장받은 학생에게만 남는다", async ({ page }) => {
  const seed = await seedCourse(2);
  const [me, other] = seed.students;
  const id = await addTemplate(seed.courseId, "연장 보고서", { dueAt: days(-1) });
  await addEntry(id, me.id, "draft", [{ id: "r1", cells: { name: "첫 행" } }]);
  const db = createTestDb();
  try {
    await db.sheetDueExtension.create({ data: { templateId: id, studentId: me.id, untilAt: days(2) } });
  } finally {
    await db.$disconnect();
  }

  await loginStudent(page, me.code, seed.courseId);
  await expect(current(page).getByRole("link", { name: "이어서 쓰기" })).toBeVisible();
  await expect(current(page)).toContainText("필수 칸을 채운 행 1 / 2");
  await expect(current(page).getByTestId("deadline")).toHaveAttribute("data-passed", "false");

  await page.context().clearCookies();
  await loginStudent(page, other.code, seed.courseId);
  await expect(page.getByText("지금 열린 과제가 없습니다")).toBeVisible();
  await expect(page.locator("body")).not.toContainText("연장 보고서");
});

test("할 것도 새 글도 없으면 안내만 있고 빈 묶음은 없다", async ({ page }) => {
  const seed = await seedCourse();
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(page.getByText("지금 열린 과제가 없습니다")).toBeVisible();
  for (const name of ["지금 할 것", "새로 올라온 것", "다음에 열리는 것"]) await expect(group(page, name)).toHaveCount(0);
  await expect(page.getByTestId("course-access")).toBeVisible();
  await expect(page.getByRole("link", { name: "내 작성 자료 내려받기" })).toBeVisible();
  await expect(page.getByRole("link", { name: "개인정보 처리 안내" })).toBeVisible();
});

test("홈을 열어 둔 사이에 탭이 닫히고 열리면 목록을 한 번씩만 다시 읽는다", async ({ page }) => {
  const seed = await seedCourse();
  await addTemplate(seed.courseId, "열린 보고서", { dueAt: days(1) });
  let reads = 0;
  page.on("request", (request) => {
    const headers = request.headers();
    if (new URL(request.url()).pathname === `/courses/${seed.courseId}` && headers.rsc === "1" && !headers["next-router-prefetch"] && !headers["next-router-segment-prefetch"]) reads += 1;
  });
  const askAgain = async () => {
    const response = page.waitForResponse(ACCESS);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await response;
  };
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(page.getByTestId("access-assessment")).toHaveAttribute("data-open", "true");
  await page.waitForLoadState("networkidle");
  await askAgain();
  await page.waitForTimeout(500);
  expect(reads, "바뀌지 않았으면 다시 읽지 않는다").toBe(0);

  await closeTabToday(seed.courseId, "assessment");
  await askAgain();
  await expect(group(page, "다음에 열리는 것").getByRole("link", { name: /수행평가/ })).toHaveAttribute("href", `/courses/${seed.courseId}/assessment`);
  await expect(group(page, "지금 할 것")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("열린 보고서");
  await askAgain();
  await askAgain();
  await page.waitForTimeout(500);
  expect(reads, "닫힘에 한 번").toBe(1);

  await reopenTabToday(seed.courseId, "assessment");
  await askAgain();
  await expect(todoLinks(page)).toHaveText([/열린 보고서/]);
  await askAgain();
  await page.waitForTimeout(500);
  expect(reads, "열림에 한 번 더").toBe(2);
});

/** 화면의 누를 것과 그 자리·크기 */
const places = (page: Page) =>
  page.locator("main a[href]:visible, main button:visible").evaluateAll((nodes) =>
    nodes.map((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return `${node.textContent?.trim()} @ ${Math.round(x)},${Math.round(y)} ${Math.round(width)}x${Math.round(height)}`;
    }),
  );

for (const outcome of ["늦게 오면", "실패하면"] as const) {
  test(`낼 것이 있는 홈: \`/access\` 응답이 ${outcome} 누를 것의 자리가 그대로다(폭 320·375와 기본)`, async ({ page }) => {
    const seed = await seedCourse();
    await addTemplate(seed.courseId, LONG_TITLE, { dueAt: days(200) });
    await addMaterial(seed.courseId, LONG_TITLE);
    let hold!: (route: Route) => void;
    let held = new Promise<Route>((resolve) => (hold = resolve));
    await page.route(ACCESS, (route) => hold(route));
    await loginStudent(page, seed.students[0].code, seed.courseId);

    for (const size of [page.viewportSize()!, { width: 375, height: 800 }, { width: 320, height: 800 }]) {
      await page.setViewportSize(size);
      held = new Promise<Route>((resolve) => (hold = resolve));
      await page.reload();
      const route = await held;
      await expect(current(page).getByRole("link", { name: "쓰기 시작" })).toBeVisible();
      const before = await places(page);
      if (outcome === "늦게 오면") {
        await route.continue();
        await expect(current(page).getByTestId("deadline")).toContainText("남은 시간");
      } else {
        const failed = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/access"));
        await route.abort();
        await failed;
      }
      expect(await places(page), `폭 ${size.width}`).toEqual(before);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "가로로 넘치지 않는다").toBeLessThanOrEqual(size.width);
    }
  });
}

test("1024px 이상은 목록이 왼쪽, 1023px 이하는 할 것이 먼저이고 목록이 아래다", async ({ page }) => {
  const seed = await seedCourse();
  await addTemplate(seed.courseId, "두 칸 보고서");
  await loginStudent(page, seed.students[0].code, seed.courseId);
  const box = async (locator: ReturnType<typeof group>) => (await locator.boundingBox())!;

  await page.setViewportSize({ width: 1024, height: 768 });
  const list = await box(group(page, "지금 할 것"));
  const content = await box(current(page));
  expect(Math.round(list.width)).toBeLessThanOrEqual(320);
  expect(list.x + list.width).toBeLessThanOrEqual(content.x);

  for (const width of [1023, 768, 375]) {
    await page.setViewportSize({ width, height: 768 });
    const below = await box(group(page, "지금 할 것"));
    const above = await box(current(page));
    expect(above.y + above.height, `폭 ${width}`).toBeLessThanOrEqual(below.y);
    expect(Math.abs(above.x - below.x), `폭 ${width}`).toBeLessThan(2);
  }
});

test("과목을 바꾼 뒤의 홈은 그 과목의 것만 보인다", async ({ page }) => {
  const seed = await seedCourse();
  const me = seed.students[0];
  const otherCourse = await createCourseFor(seed.teacherId, seed.schoolYearId, { subject: `과학${crypto.randomUUID().slice(0, 4)}`, classNo: 2 });
  await addStudentsTo(otherCourse.id, [me.number]);
  const db = createTestDb();
  try {
    const other = await db.student.findFirstOrThrow({ where: { courseId: otherCourse.id } });
    const owner = { teacherId: seed.teacherId, schoolYearId: seed.schoolYearId };
    const link = await db.studentLink.create({ data: owner });
    for (const [studentId, courseId] of [[me.id, seed.courseId], [other.id, otherCourse.id]]) {
      await db.studentLinkMember.create({ data: { ...owner, linkId: link.id, studentId, courseId } });
    }
  } finally {
    await db.$disconnect();
  }
  await addTemplate(seed.courseId, "앞 과목 과제");
  await addMaterial(seed.courseId, "앞 과목 자료");
  await addTemplate(otherCourse.id, "뒤 과목 과제");
  await addMaterial(otherCourse.id, "뒤 과목 자료");

  await loginStudent(page, me.code, seed.courseId);
  await expect(todoLinks(page)).toHaveText([/앞 과목 과제/]);
  await page.getByRole("button", { name: "과목 바꾸기" }).click();
  await page.getByRole("menu", { name: "과목 바꾸기" }).getByRole("menuitem", { name: new RegExp(otherCourse.subject) }).click();
  await page.waitForURL(`**/courses/${otherCourse.id}?notice=switched`);
  await expect(todoLinks(page)).toHaveText([/뒤 과목 과제/]);
  await expect(group(page, "새로 올라온 것").getByRole("link")).toHaveText([/뒤 과목 자료/]);
  await expect(page.locator("main")).not.toContainText("앞 과목");
});
