import { expect, test, type Locator, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { expectSaved, loginStudent, openGrid, pendingDump, seedSheetCourse } from "./support/sheets";

// 이슈 282: 수업 중에 세션이 끝나면(재발급·다른 곳의 조치) 화면이 조용히 멈추지 않고 다시 로그인하라고 알린다. 쓰던 글은 이 기기에 남는다.
test.describe.configure({ timeout: 120_000 });

const notice = (page: Page) => page.getByTestId("login-ended");

async function endSessions(studentId: string) {
  const db = createTestDb();
  try {
    await db.session.updateMany({ where: { studentId }, data: { revokedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
}
/** 화면의 시간 확인(30초 주기)을 당긴다. */
const ask = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));

test("표 화면: 아무것도 쓰지 않고 있어도 알리고, 그 뒤에 쓴 글은 이 기기에 남는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.getByLabel("1번째 행 이름", { exact: true }).fill("끝나기 전");
  await expectSaved(page);
  await expect(notice(page)).toHaveCount(0);

  await endSessions(student.id);
  await ask(page);
  await expect(notice(page)).toContainText("로그인이 끝났습니다. 다시 로그인해 주세요.");
  await expect(notice(page)).toContainText("표에 쓰던 글은 이 기기에 남아 있습니다.");
  await expect(notice(page).getByRole("link", { name: "로그인 화면으로" })).toHaveAttribute("href", "/login");

  await page.getByLabel("1번째 행 이름", { exact: true }).fill("끝난 뒤에 쓴 글");
  await page.getByLabel("1번째 행 이름", { exact: true }).blur();
  await expect.poll(() => pendingDump(page)).toContain("끝난 뒤에 쓴 글");
  await notice(page).getByRole("link", { name: "로그인 화면으로" }).click();
  await expect(page).toHaveURL(/\/login/);
});

test("강좌 홈에서도 알린다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await expect(page.getByTestId("access-assessment")).toBeVisible();
  await endSessions(student.id);
  const card = page.getByTestId("access-assessment");
  const before = await card.boundingBox();
  await ask(page);
  await expect(notice(page)).toHaveCount(1);
  await expect(page.getByTestId("bottom-notices").getByTestId("login-ended")).toBeInViewport();
  expect(await card.boundingBox()).toEqual(before);
});

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const boxOf = async (target: Locator) => (await target.boundingBox())!;

for (const width of [1366, 1024, 768, 375]) {
  test(`폭 ${width}: 안내가 떠도 표와 「제출」은 그 자리고, 같은 곳을 누르면 같은 행이 눌린다`, async ({ page }) => {
    const seed = await seedSheetCourse();
    const [student] = seed.students;
    await loginStudent(page, student.code, seed.courseId);
    await page.setViewportSize({ width, height: 768 });
    await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
    const submit = page.getByRole("button", { name: "제출", exact: true });
    const check = page.getByRole("checkbox", { name: "2번째 행 확인" });
    await check.scrollIntoViewIfNeeded();
    const before = [await boxOf(submit), await boxOf(check)];

    await endSessions(student.id);
    await ask(page);
    await expect(notice(page)).toHaveCount(1);
    const after = [await boxOf(submit), await boxOf(check)];
    expect(after).toEqual(before);
    for (const box of after) expect(overlaps(await boxOf(notice(page)), box)).toBe(false);
    await page.mouse.click(before[1].x + before[1].width / 2, before[1].y + before[1].height / 2);
    await expect(check).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "1번째 행 확인" })).not.toBeChecked();

    await page.emulateMedia({ media: "print" });
    await expect(notice(page)).toBeHidden();
  });
}

test("창을 연 동안에도 창 안에 보이고, 쓰던 칸·「완료」를 가리거나 초점을 빼앗지 않는다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.getByRole("button", { name: "1번째 행 소감 (긴 글 편집창 열기)" }).click();
  const dialog = page.getByRole("dialog");
  const writing = dialog.getByRole("textbox");
  await writing.fill("쓰는 중");
  await endSessions(student.id);
  await ask(page);

  const inside = dialog.getByTestId("login-ended");
  await expect(inside).toBeVisible();
  await expect(writing).toBeFocused();
  const done = dialog.getByRole("button", { name: "완료" });
  for (const target of [writing, done]) expect(overlaps(await boxOf(inside), await boxOf(target))).toBe(false);
  await inside.getByRole("link", { name: "다시 로그인" }).click({ trial: true }); // 창 뒤에 가리지 않는다
  // 화상 키보드로 보이는 높이가 300만 남아도 긴 글 칸에 쓸 자리가 있다
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 375, height: 300 });
  await expect.poll(async () => (await boxOf(writing)).height).toBeGreaterThanOrEqual(80);
  await page.setViewportSize(size);
  await done.click();
  await expect(dialog).toHaveCount(0);

  // 끝난 뒤에 연 창에도 보인다
  await page.getByRole("button", { name: /^1번째 행 문항 \(문항 고르기 창 열기\)/ }).click();
  await expect(page.getByTestId("problem-dialog").getByTestId("login-ended")).toBeVisible();
});
