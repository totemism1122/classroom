import { expect, test } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { createTestDb } from "../db/helpers";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 교사 명단의 마지막 접속 시각(이슈 309). iPad·크롬북 둘 다.

test("명단에 마지막 접속 시각이나 기록 없음을 보이고, 오래 접속하지 않은 순서로 볼 수 있다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(2094));
  const db = createTestDb();
  try {
    for (const [number, lastSeenAt] of [[1, "2026-12-03T01:00:00Z"], [2, null], [3, "2026-12-01T01:00:00Z"]] as const) {
      const student = await db.student.create({ data: { courseId: course.id, number, name: "홍길동", codeHash: `e2e-seen-${crypto.randomUUID()}`, codeIssuedAt: new Date() } });
      if (lastSeenAt) await db.session.create({ data: { studentId: student.id, tokenHash: `e2e-seen-${crypto.randomUUID()}`, lastSeenAt: new Date(lastSeenAt), expiresAt: new Date(lastSeenAt) } });
    }
    // 비활성 줄은 단추가 넷이다
    await db.student.create({ data: { courseId: course.id, number: 4, name: "홍길동", status: "inactive", codeHash: `e2e-seen-${crypto.randomUUID()}`, codeIssuedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/students`);

  const rows = page.getByTestId("student-row");
  await expect(rows.nth(0)).toContainText("약 12-03 10:00");
  await expect(rows.nth(1)).toContainText("최근 접속 기록 없음");

  const sort = page.getByRole("button", { name: "마지막 접속" });
  const header = page.getByRole("columnheader", { name: "마지막 접속" });
  await sort.click();
  await expect(header).toHaveAttribute("aria-sort", "ascending");
  await expect(sort).toContainText("▲");
  await expect(rows.locator("td:first-child")).toHaveText(["2", "4", "3", "1"]);
  await sort.click();
  await expect(rows.locator("td:first-child")).toHaveText(["1", "2", "3", "4"]);

  // 열이 늘어도 줄이 높아지지 않고(단추 한 줄·글자 꺾임 없음) 화면이 가로로 넘치지 않는다. 좁은 화면에서는 표만 가로로 민다.
  const rowHeights = () => rows.evaluateAll((list) => list.map((row) => Math.round(row.getBoundingClientRect().height)));
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  for (const width of [1024, 375]) {
    await page.setViewportSize({ width, height: 768 });
    // 활성 줄은 단추 한 줄 높이다(비활성 줄은 단추가 넷이라 따로 본다)
    for (const height of (await rowHeights()).slice(0, 3)) expect(height, `폭 ${width}`).toBeLessThanOrEqual(64);
    expect(await overflow(), `폭 ${width}`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 1024, height: 768 });
  expect(await page.locator("table").first().evaluate((table) => table.getBoundingClientRect().width - table.parentElement!.clientWidth)).toBeLessThanOrEqual(0);

  // 긴 이름이 있어 표가 조금 밀려도 단추 글자는 꺾이지 않고 아이콘은 줄지 않는다
  const renamed = createTestDb();
  try {
    await renamed.student.updateMany({ where: { courseId: course.id, number: 1 }, data: { name: "남궁가나다라마" } });
  } finally {
    await renamed.$disconnect();
  }
  await page.reload();
  await expect(rows.nth(0)).toContainText("남궁가나다라마");
  for (const width of [1024, 375]) {
    await page.setViewportSize({ width, height: 768 });
    const buttons = await rows.locator("button").evaluateAll((list) =>
      list.map((button) => {
        const text = document.createRange();
        const label = [...button.childNodes].find((node) => node.nodeType === Node.TEXT_NODE)!;
        text.selectNodeContents(label);
        return { label: label.textContent, lines: text.getClientRects().length, icon: Math.round(button.querySelector("svg")!.getBoundingClientRect().width) };
      }),
    );
    expect(buttons.filter((b) => b.lines !== 1 || b.icon !== 20), `폭 ${width}`).toEqual([]);
    for (const height of (await rowHeights()).slice(0, 3)) expect(height, `폭 ${width}`).toBeLessThanOrEqual(64);
    expect(await overflow(), `폭 ${width}`).toBeLessThanOrEqual(0);
  }
});
