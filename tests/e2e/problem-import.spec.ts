import { expect, test } from "@playwright/test";
import ExcelJS from "exceljs";
import { loginAsTeacher } from "./support/admin";
import { createCourseFor, createTeacherAccount, createUnitFor, ensureSchoolYear } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";

// 문항 xlsx 일괄 등록 화면 E2E (이슈 #53). iPad 1024×768과 크롬북 1366×768 모두에서 돈다.
// 흐름: 양식 내려받기 → 오류가 있는 파일의 미리보기(확정 불가) → 양식 그대로 올려 미리보기 → 확정 → 비공개 문항 3개.

test.describe.configure({ timeout: 120_000 });

const YEAR = 2090;
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

test("양식 내려받기 → 오류 파일은 확정할 수 없다 → 양식 그대로 미리보기 → 확정하면 비공개 문항이 생긴다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const unit = await createUnitFor(course.id);
  await loginAsTeacher(page, teacher);

  await page.goto(`/admin/courses/${course.id}/units/${unit.id}/import`);
  await expect(page.getByRole("heading", { name: "문항 일괄 등록", level: 1 })).toBeVisible();
  await expect(page.getByText(unit.title)).toBeVisible();

  // 1) 양식 내려받기
  // 링크의 주소에서 같은 쿠키로 받는다(WebKit 하네스는 다운로드 이벤트를 안정적으로 주지 않아 파일 저장 대신 바이트를 읽는다).
  const link = page.getByRole("link", { name: "양식 내려받기" });
  await expect(link).toHaveAttribute("download", "");
  const href = (await link.getAttribute("href"))!;
  expect(href).toBe(`/api/admin/courses/${course.id}/units/${unit.id}/problems/template.xlsx`);
  const template = Buffer.from(
    await page.evaluate(async (url) => {
      const res = await fetch(url);
      if (!res.ok || !res.headers.get("content-disposition")?.startsWith("attachment")) throw new Error(`양식 응답 이상: ${res.status}`);
      return Array.from(new Uint8Array(await res.arrayBuffer()));
    }, href),
  );

  // 2) 오류가 있는 파일: 행별 오류가 보이고 확정 버튼이 잠겨 있다
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("문항");
  sheet.addRow(["난이도", "본문", "정답", "해설", "순서"]);
  sheet.addRow(["하", "정상 문항", "", "", ""]);
  sheet.addRow(["중", { formula: "1+1", result: 2 }, "", "", ""]);
  sheet.addRow(["상", "![그림](blob:123e4567-e89b-12d3-a456-426614174000)", "", "", ""]);
  const bad = Buffer.from(await workbook.xlsx.writeBuffer());
  const input = page.getByLabel(/문항 파일/);
  await input.setInputFiles({ name: "오류.xlsx", mimeType: XLSX_TYPE, buffer: bad });
  await page.getByRole("button", { name: "미리보기" }).click();
  await expect(page.getByTestId("import-summary")).toHaveText("등록할 문항 1개 (하 1 · 중 0 · 상 0) · 오류 2건");
  const issues = page.getByTestId("import-issues");
  await expect(issues).toContainText("3행: 본문: 수식 셀은 받을 수 없습니다.");
  await expect(issues).toContainText("4행: 본문: 일괄 등록에서는 그림을 받지 않습니다. 그림은 편집기에서 추가하세요.");
  await expect(page.getByRole("button", { name: "이 문항들 등록" })).toBeDisabled();

  // 3) 양식 그대로: 예시 세 문항이 오류 없이 미리보기에 나온다. 미리보기는 아무것도 만들지 않는다.
  await input.setInputFiles({ name: "양식.xlsx", mimeType: XLSX_TYPE, buffer: template });
  await expect(page.getByTestId("import-summary")).toHaveCount(0); // 파일을 바꾸면 이전 미리보기는 사라진다
  await page.getByRole("button", { name: "미리보기" }).click();
  await expect(page.getByTestId("import-summary")).toHaveText("등록할 문항 3개 (하 1 · 중 1 · 상 1) · 오류 0건");
  await expect(page.getByTestId("import-row")).toHaveCount(3);
  const listUrl = `/api/admin/courses/${course.id}/units/${unit.id}/problems`;
  expect(((await pageFetch(page, listUrl)).body as { problems: unknown[] }).problems).toHaveLength(0);

  // 4) 확정
  await page.getByRole("button", { name: "이 문항들 등록" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("문항 3개를 비공개로 등록했습니다(하 1 · 중 1 · 상 1)");
  await expect(page.getByTestId("import-summary")).toHaveCount(0);
  const problems = ((await pageFetch(page, listUrl)).body as { problems: { difficulty: string; sort: number; published: boolean; bodyMd: string }[] }).problems;
  expect(problems.map((p) => [p.difficulty, p.sort, p.published])).toEqual([["low", 1, false], ["mid", 1, false], ["high", 1, false]]);
  expect(problems[1].bodyMd).toContain("| $x$ | 1 | 2 | 3 |");
});

test("읽기 전용 학년도의 소단원은 안내만 보이고 파일을 고를 수 없다 · 남의 소단원 주소는 404 화면", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const readOnly = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR + 1, true));
  const unit = await createUnitFor(readOnly.id);
  const other = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR), { classNo: 2 });
  await loginAsTeacher(page, teacher);

  await page.goto(`/admin/courses/${readOnly.id}/units/${unit.id}/import`);
  await expect(page.getByText("읽기 전용 학년도라 문항을 등록할 수 없습니다.")).toBeVisible();
  await expect(page.getByLabel(/문항 파일/)).toBeDisabled();

  // 내 다른 강좌의 경로에 이 소단원 id를 넣으면 존재 여부를 알리지 않고 404다
  const response = await page.goto(`/admin/courses/${other.id}/units/${unit.id}/import`);
  expect(response!.status()).toBe(404);
});
