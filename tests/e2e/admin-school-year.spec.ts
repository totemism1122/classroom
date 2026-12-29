import { expect, test } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 학년도 날짜 고치기와 빈 학년도 지우기(이슈 #226, ADR 0034). iPad·크롬북 모두에서 돈다.
// 날짜는 다른 시험의 학년도(2040~2094)와 겹치지 않는 1900년대를 쓰고, 두 프로젝트가 병렬이라 연도 대역을 나눈다.

test("owner는 영향을 확인한 뒤 학년도 날짜를 고치고, 빈 학년도만 지운다", async ({ page }, testInfo) => {
  const owner = await createTeacherAccount("active", "owner");
  const year = (testInfo.project.name === "ipad" ? 2001 : 2021) + Math.floor(Math.random() * 18);
  await loginAsTeacher(page, owner);
  await page.goto("/admin/courses");

  const past = year - 100; // 시작·종료일만 1900년대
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
  await form.getByRole("button", { name: "영향 보기" }).click();
  await expect(form.getByTestId("dates-preview")).toContainText("저장하면: 남은 수업일 0일, 하루 상한 $0.0000");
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
