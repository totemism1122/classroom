import { expect, test } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { createCourseFor, createTeacherAccount, ensureSchoolYear, removeSchoolYear } from "./support/fixtures";

// 학년도 날짜 고치기와 빈 학년도 지우기(이슈 #226, ADR 0034). iPad·크롬북 모두에서 돈다.
// 연도는 다른 spec이 쓰지 않는 2080(iPad)·2098(크롬북)이고, 날짜는 다른 학년도와 겹치지 않는 1900년대다.

test("owner는 영향을 확인한 뒤 학년도 날짜를 고치고, 빈 학년도만 지운다", async ({ page }, testInfo) => {
  const owner = await createTeacherAccount("active", "owner");
  const year = testInfo.project.name === "ipad" ? 2080 : 2098;
  await removeSchoolYear(year); // 앞선 실패가 남긴 것
  await loginAsTeacher(page, owner);
  await page.goto("/admin/courses");

  const past = year - 150; // 시작·종료일만 1900년대
  const create = page.getByRole("region", { name: "학년도 만들기 (관리 교사)" });
  await create.getByLabel("학년도").fill(String(year));
  await create.getByLabel("시작일").fill(`${past}-03-02`);
  await create.getByLabel("종료일").fill(`${past}-12-20`);
  await create.getByRole("button", { name: "학년도 만들기" }).click();
  const section = page.getByRole("region", { name: `${year}학년도`, exact: true });
  await expect(section.getByText(`${past}-03-02 ~ ${past}-12-20`)).toBeVisible();

  await section.getByRole("button", { name: `${year}학년도 날짜 고치기` }).click();
  const form = section.getByRole("form", { name: `${year}학년도 날짜 고치기` });
  const save = form.getByRole("button", { name: "날짜 저장" });
  await expect(save).toBeDisabled();
  await form.getByLabel("종료일").fill(`${past}-12-10`);
  // 응답을 기다리는 동안에는 날짜를 바꾸거나 폼을 닫지 못한다: 미리 보지 않은 날짜가 저장되면 안 된다.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/admin/school-years/*?mode=preview", async (route) => {
    await held;
    await route.continue();
  });
  await form.getByRole("button", { name: "영향 보기" }).click();
  await expect(form.getByLabel("시작일")).toBeDisabled();
  await expect(form.getByLabel("종료일")).toBeDisabled();
  await expect(section.getByRole("button", { name: `${year}학년도 날짜 고치기` })).toBeDisabled();
  release();
  const effect = form.getByTestId("dates-preview");
  await expect(effect).toContainText("저장하면: 이번 달 남은 수업일 0일, 오늘 전체 상한 $0.0000");
  await expect(effect).toContainText("저장하면 오늘 AI 질문이 막힙니다.");
  await page.unroute("**/api/admin/school-years/*?mode=preview");
  await expect(save).toBeEnabled();
  await form.getByLabel("종료일").fill(`${past}-12-11`); // 다시 바꾸면 미리보기부터
  await expect(save).toBeDisabled();
  await form.getByRole("button", { name: "영향 보기" }).click();
  await save.click();
  await expect(page.getByTestId("panel-message")).toHaveText(`${year}학년도의 날짜를 고쳤습니다.`);
  await expect(section.getByText(`${past}-03-02 ~ ${past}-12-11`)).toBeVisible();

  const dialog = page.getByRole("dialog");
  await section.getByRole("button", { name: `${year}학년도 지우기` }).click();
  await dialog.getByRole("button", { name: "학년도 지우기" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText(`${year}학년도를 지웠습니다.`);
  await expect(section).toHaveCount(0);
});

test("강좌가 있는 학년도는 지우지 못하고, 관리 교사가 아니면 버튼이 없다", async ({ page }) => {
  const owner = await createTeacherAccount("active", "owner");
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(2092);
  await createCourseFor(owner.id, yearId);
  await loginAsTeacher(page, owner);
  await page.goto("/admin/courses");
  const section = page.getByRole("region", { name: "2092학년도", exact: true });
  await section.getByRole("button", { name: "2092학년도 지우기" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "학년도 지우기" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("강좌가 있는 학년도는 지울 수 없습니다.");
  await expect(section).toBeVisible();

  await page.context().clearCookies();
  await loginAsTeacher(page, teacher);
  await page.goto("/admin/courses");
  await expect(section.getByText("2092-03-02 ~ 2093-02-28")).toBeVisible();
  await expect(section.getByRole("button", { name: "2092학년도 지우기" })).toHaveCount(0);
  await expect(section.getByRole("button", { name: "2092학년도 날짜 고치기" })).toHaveCount(0);
});
