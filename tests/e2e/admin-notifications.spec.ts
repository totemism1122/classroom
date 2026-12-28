import { expect, test } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 교사 화면 머리글의 알림 배지·목록 E2E (이슈 #146, ADR 0023 3절): 배지 수 → 읽음 → 배지 감소, 모두 읽음, 다른 교사 알림은 세지 않는다.

test.describe.configure({ timeout: 90_000 });

const YEAR = 2087;

async function seedNotifications(teacherId: string, otherTeacherId: string) {
  const yearId = await ensureSchoolYear(YEAR);
  const course = await createCourseFor(teacherId, yearId);
  const otherCourse = await createCourseFor(otherTeacherId, yearId, { classNo: 2 });
  const db = createTestDb();
  try {
    await db.notification.createMany({
      data: [
        { teacherId, courseId: course.id, kind: "remember_reuse", body: "내 강좌 알림 하나" },
        { teacherId, kind: "ai_budget", body: "내 개인 알림 둘" },
        { teacherId: otherTeacherId, courseId: otherCourse.id, kind: "remember_reuse", body: "남의 알림" },
        { teacherId: otherTeacherId, kind: "ai_budget", body: "남의 개인 알림" },
      ],
    });
  } finally {
    await db.$disconnect();
  }
}

test("머리글 배지는 내 알림 수를 보여 주고, 읽음 처리하면 줄어들며, 모두 읽음이면 사라진다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const other = await createTeacherAccount("active");
  await seedNotifications(teacher.id, other.id);
  await loginAsTeacher(page, teacher);

  const badge = page.getByTestId("notification-badge");
  await expect(badge).toHaveText("2");
  const bell = page.getByRole("button", { name: /^알림/ });
  await expect(bell).not.toHaveAttribute("aria-controls"); // 패널이 없을 때는 가리키지 않는다
  await bell.click();
  await expect(bell).toHaveAttribute("aria-controls", "notification-panel");
  const items = page.getByTestId("notification-item");
  await expect(items).toHaveCount(2);
  await expect(page.getByText("남의")).toHaveCount(0);

  await items.filter({ hasText: "내 강좌 알림 하나" }).getByRole("button", { name: "읽음" }).click();
  await expect(badge).toHaveText("1");
  await expect(items.filter({ hasText: "내 강좌 알림 하나" })).toHaveAttribute("data-read", "true");

  // 새로고침해도 읽음 상태가 서버에 남아 있다
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("notification-badge")).toHaveText("1");

  await page.getByRole("button", { name: /^알림/ }).click();
  await page.getByRole("button", { name: "모두 읽음" }).click();
  await expect(page.getByTestId("notification-badge")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "알림", exact: true })).toBeVisible();
  await expect(page.getByTestId("notification-item").filter({ has: page.getByRole("button", { name: "읽음", exact: true }) })).toHaveCount(0);

  // 새로 온 알림은 다른 화면으로 옮기면(새로고침 없이) 배지에 나온다
  await page.keyboard.press("Escape");
  const db = createTestDb();
  try {
    await db.notification.create({ data: { teacherId: teacher.id, kind: "ai_budget", body: "뒤에 온 알림" } });
  } finally {
    await db.$disconnect();
  }
  await page.locator("#app-sidebar").getByRole("link", { name: "감사 기록", exact: true }).click();
  await page.waitForURL(/\/admin\/audit$/);
  await expect(page.getByTestId("notification-badge")).toHaveText("1");
});

test("화면 이동 때 보낸 조회가 늦게 도착해도 '모두 읽음' 뒤의 배지를 되살리지 않는다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const other = await createTeacherAccount("active");
  await seedNotifications(teacher.id, other.id);
  await loginAsTeacher(page, teacher);
  const badge = page.getByTestId("notification-badge");
  await expect(badge).toHaveText("2");

  // 이동 때의 배지 조회(limit=0)는 읽기 전의 응답을 받아 둔 채 붙잡는다
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  await page.route(/\/api\/admin\/notifications\?limit=0$/, async (route) => {
    const response = await route.fetch();
    held = true;
    await gate;
    await route.fulfill({ response });
  });
  await page.locator("#app-sidebar").getByRole("link", { name: "감사 기록", exact: true }).click();
  await page.waitForURL(/\/admin\/audit$/);
  await expect.poll(() => held).toBe(true);

  await page.getByRole("button", { name: /^알림/ }).click();
  await page.getByRole("button", { name: "모두 읽음" }).click();
  await expect(badge).toHaveCount(0);

  const late = page.waitForResponse(/\/api\/admin\/notifications\?limit=0$/);
  release();
  await (await late).finished();
  await page.waitForTimeout(500); // 늦은 응답이 화면에 반영될 틈
  await expect(badge).toHaveCount(0);
});
