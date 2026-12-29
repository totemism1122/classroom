import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { expectSaved, hydrated, loginStudent, openGrid, readAttachments, readEntry, seedProblems } from "./support/sheets";

// 3단계 관문(이슈 115): 교사 템플릿 시나리오 3종. 교사가 편집기에서 처음부터 템플릿을 만들어 게시하고, 학생이 쓰고(제출은 해당할 때만),
// 교사가 채점·기록하고, xlsx(·zip)를 받아 다시 열어 확인하는 데까지 한 흐름씩 간다. 개별 화면의 세부는 각 이슈의 spec이 맡고 여기는 관통만 본다.
// iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다. 학생은 별도 브라우저 컨텍스트(다른 기기)다.
test.describe.configure({ timeout: 300_000 });

const YEAR = 2084; // 다른 spec이 쓰는 학년도와 겹치지 않는 값
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));
const cell = (page: Page, row: number, label: string) => page.getByLabel(`${row}번째 행 ${label}`, { exact: true });

type NewColumn = { label: string; type?: string; required?: boolean; teacherOnly?: boolean };

/** 템플릿 목록에서 새로 만들어 편집기를 열고 템플릿 id를 돌려준다. */
async function createTemplate(page: Page, courseId: string, title: string, mode: "assessment" | "portfolio"): Promise<string> {
  await page.goto(`/admin/courses/${courseId}/templates`);
  await hydrated(page);
  await page.getByRole("button", { name: "새로 만들기" }).click();
  await page.getByLabel("새 템플릿 제목").fill(title);
  await page.getByLabel("새 템플릿 종류").selectOption(mode);
  await page.getByRole("button", { name: "만들고 편집하기" }).click();
  await page.waitForURL(/\/templates\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  return page.url().split("/").pop()!;
}

/** 편집기에서 열을 채운다(새 템플릿은 빈 열 하나로 시작한다). */
async function fillColumns(page: Page, columns: NewColumn[]): Promise<void> {
  for (const [index, column] of columns.entries()) {
    if (index > 0) await page.getByRole("button", { name: "열 추가" }).click();
    await page.getByLabel(`${index + 1}번째 열 이름`).fill(column.label);
    if (column.type) await page.getByLabel(`${column.label} 유형`).selectOption(column.type);
    if (column.required) await page.getByLabel(`${column.label} 필수`).check();
    if (column.teacherOnly) await page.getByLabel(`${column.label} 교사 전용`).check();
  }
  await expect(page.getByTestId("column-errors")).toHaveCount(0);
}

async function saveAndPublish(page: Page): Promise<void> {
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다");
  await page.getByRole("button", { name: "게시", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("학생에게 게시했습니다");
}

/** 학생 기록 목록 화면에서 한 학생의 기록 화면을 연다. */
async function openEntryOf(page: Page, courseId: string, templateId: string, index = 0): Promise<void> {
  await page.goto(`/admin/courses/${courseId}/templates/${templateId}/entries`);
  await hydrated(page);
  await page.getByTestId("entry-row").nth(index).getByRole("link", { name: /기록 열기/ }).click();
  await page.waitForURL(/\/entries\/[0-9a-f-]{36}$/);
  await hydrated(page);
}

/** 내보내기 링크(같은 세션 쿠키)에서 파일 바이트를 받는다. WebKit 하네스는 download 이벤트가 불안정해 주소를 직접 읽는다(teacher-export spec과 같다). */
async function fetchLink(page: Page, testId: "export-xlsx" | "export-images"): Promise<Buffer> {
  const href = (await page.getByTestId(testId).getAttribute("href"))!;
  const received = await page.evaluate(async (url) => {
    const res = await fetch(url);
    return { status: res.status, bytes: Array.from(new Uint8Array(await res.arrayBuffer())) };
  }, href);
  expect(received.status).toBe(200);
  return Buffer.from(received.bytes);
}

async function readXlsx(bytes: Buffer): Promise<unknown[][]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as never);
  const lines: unknown[][] = [];
  workbook.worksheets[0].eachRow((row) => lines.push((row.values as unknown[]).slice(1)));
  return lines;
}

test("시나리오 1 수행평가 고정 행: 교사가 행별 지정 문항이 있는 표를 만들고 게시 → 학생 작성·제출 → 교사 의견·채점 → xlsx", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1, 2]);
  const problems = await seedProblems(course.id);
  await loginAsTeacher(page, teacher);

  // 교사: 처음부터 만든다(고정 2행, 문항 열의 행별 지정, 필수 풀이 열, 교사 전용 의견 열)
  const templateId = await createTemplate(page, course.id, "1학기 수행평가", "assessment");
  await page.getByLabel("행 방식").selectOption("fixed");
  await page.getByLabel("행 수").fill("2");
  await fillColumns(page, [{ label: "문항", type: "problem_ref" }, { label: "풀이", type: "text", required: true }, { label: "교사 의견", type: "text", teacherOnly: true }]);
  const section = page.getByTestId("preset-section");
  await section.getByText("행별 문항 미리 지정").click();
  const dialog = page.getByTestId("preset-dialog");
  for (const [row, pick] of [[1, "하 1번"], [2, "중 1번"]] as const) {
    await section.getByRole("button", { name: `문항 ${row}번째 행 문항 고르기` }).click();
    await dialog.getByLabel("소단원").selectOption(problems.unitId);
    await dialog.getByRole("button", { name: `${pick} 이 문항으로 지정` }).click();
    await expect(dialog).toHaveCount(0);
  }
  await expect(section.getByTestId("preset-row").first()).toContainText("하 문항 본문");
  await expect(section.getByTestId("preset-row").nth(1)).toContainText("중 문항 본문");
  await saveAndPublish(page);

  // 학생: 지정 문항 두 개가 정해져 있고 풀이만 쓴다. 한 행만 쓰면 제출이 막히고, 둘 다 쓰면 제출되어 잠긴다
  const context = await newGuestContext(browser, baseURL!, testInfo);
  const studentPage = await context.newPage();
  studentPage.on("dialog", (d) => void d.accept());
  try {
    await loginStudent(studentPage, student.code, course.id);
    await openGrid(studentPage, course.id, "assessment", templateId);
    await expect(studentPage.locator('[data-preset="true"]')).toHaveCount(2);
    await cell(studentPage, 1, "풀이").fill("첫 번째 풀이");
    await studentPage.getByRole("button", { name: "제출" }).click();
    await expect(studentPage.getByTestId("submit-message")).toContainText("2번째 행");
    await cell(studentPage, 2, "풀이").fill("두 번째 풀이");
    await studentPage.getByRole("button", { name: "제출" }).click();
    await expect(studentPage.getByTestId("sheet-locked")).toContainText(/제출 완료 \d\d-\d\d \d\d:\d\d/);
    await expect(cell(studentPage, 1, "풀이")).toBeDisabled();
    expect((await readEntry(templateId, (await studentIdOf(course.id, student.number))))!.status).toBe("submitted");
  } finally {
    await context.close();
  }

  // 교사: 목록에는 제출과 미작성이 구분되어 있고, 의견·총점을 쓴 뒤 채점 완료한다
  await page.goto(`/admin/courses/${course.id}/templates/${templateId}/entries`);
  await hydrated(page);
  await expect(page.getByTestId("entry-row").nth(0).getByTestId("entry-label")).toHaveText("제출");
  await expect(page.getByTestId("entry-row").nth(1).getByTestId("entry-label")).toHaveText("미작성");
  await openEntryOf(page, course.id, templateId);
  await expect(page.getByText("첫 번째 풀이")).toBeVisible();
  await cell(page, 1, "교사 의견").fill("논리가 분명함");
  await page.getByLabel("총점", { exact: true }).fill("18");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다");
  await page.getByRole("button", { name: "채점 완료" }).click();
  await expect(page.getByTestId("status-label")).toHaveText("채점 완료");

  // xlsx: 다시 열어 학생·상태·총점·학생 입력·교사 열이 맞고, 지정 문항은 문항 열에 요약으로 남는다
  await page.goto(`/admin/courses/${course.id}/templates/${templateId}/entries`);
  await hydrated(page);
  const lines = await readXlsx(await fetchLink(page, "export-xlsx"));
  expect(lines[0]).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "총점", "행", "문항", "풀이", "교사 의견"]);
  expect(lines[1].slice(0, 3)).toEqual([1, "학생1", "채점 완료"]);
  expect(lines[1][5]).toBe(18);
  expect(String(lines[1][7])).toContain("하 문항 본문"); // 지정 문항은 요약으로 남는다
  expect(String(lines[2][7])).toContain("중 문항 본문");
  expect(lines[1].slice(8)).toEqual(["첫 번째 풀이", "논리가 분명함"]);
  expect(lines[2][8]).toBe("두 번째 풀이");
  expect(lines.find((line) => line[0] === 2)!.slice(0, 3)).toEqual([2, "학생2", "미작성"]);
});

test("시나리오 2 포트폴리오 가변 행: 제출 없이 누적 → 교사 코멘트·메모 → 학생이 이어서 더함 → xlsx는 '작성 중'", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);

  const templateId = await createTemplate(page, course.id, "독서 포트폴리오", "portfolio");
  await expect(page.getByLabel("행 방식")).toBeDisabled(); // 포트폴리오는 가변 행뿐이다
  await fillColumns(page, [{ label: "책 제목", type: "text" }, { label: "읽은 날", type: "date" }, { label: "교사 코멘트", type: "text", teacherOnly: true }]);
  await saveAndPublish(page);

  const context = await newGuestContext(browser, baseURL!, testInfo);
  const studentPage = await context.newPage();
  studentPage.on("dialog", (d) => void d.accept());
  try {
    await loginStudent(studentPage, student.code, course.id);
    await openGrid(studentPage, course.id, "portfolio", templateId);
    await expect(studentPage.getByRole("button", { name: "제출" })).toHaveCount(0); // 제출이 없다
    await studentPage.getByRole("button", { name: "행 추가" }).click();
    await cell(studentPage, 1, "책 제목").fill("어린 왕자");
    await cell(studentPage, 1, "읽은 날").fill("2027-04-01");
    await expectSaved(studentPage);

    // 교사: 기록은 '작성 중'이고, 교사 코멘트와 셀 메모를 단다(채점 완료는 없다)
    await openEntryOf(page, course.id, templateId);
    await expect(page.getByTestId("status-label")).toHaveText("작성 중");
    await expect(page.getByRole("button", { name: "채점 완료" })).toBeDisabled();
    await cell(page, 1, "교사 코멘트").fill("좋은 책이에요");
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await expect(page.getByTestId("panel-message")).toContainText("저장했습니다");
    await page.getByRole("button", { name: "1번째 행 책 제목 메모 달기" }).click();
    await page.getByRole("textbox", { name: /메모 내용/ }).fill("줄거리도 한 줄 적어 보세요");
    await page.getByRole("button", { name: "메모 저장" }).click();
    await expect(page.getByTestId("note-dialog")).toHaveCount(0);

    // 학생: 메모가 보이고(포트폴리오는 항상), 교사 코멘트는 보이지 않으며, 행을 더해 이어 쓴다(누적)
    await studentPage.reload();
    await expect(studentPage.getByRole("button", { name: "행 추가" })).toBeEnabled();
    await expect(studentPage.getByRole("button", { name: "1번째 행 책 제목 선생님 메모 읽기" })).toBeVisible();
    expect(await studentPage.content()).not.toContain("좋은 책이에요");
    await studentPage.getByRole("button", { name: "행 추가" }).click();
    await cell(studentPage, 2, "책 제목").fill("데미안");
    await expectSaved(studentPage);
    expect(((await readEntry(templateId, await studentIdOf(course.id, student.number)))!.dataJson as { rows: unknown[] }).rows).toHaveLength(2);
  } finally {
    await context.close();
  }

  // xlsx: 상태는 '작성 중'(제출 시각 없음), 행이 누적되어 있고 교사 코멘트가 있다
  await page.goto(`/admin/courses/${course.id}/templates/${templateId}/entries`);
  await hydrated(page);
  const lines = await readXlsx(await fetchLink(page, "export-xlsx"));
  expect(lines[0]).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "총점", "행", "책 제목", "읽은 날", "교사 코멘트"]);
  expect(lines[1].slice(0, 3)).toEqual([1, "학생1", "작성 중"]);
  expect(lines[1][4] ?? null).toBeNull();
  expect(lines[1][7]).toBe("어린 왕자");
  expect((lines[1][8] as Date).toISOString().slice(0, 10)).toBe("2027-04-01");
  expect(lines[1][9]).toBe("좋은 책이에요");
  expect(lines[2][7]).toBe("데미안");
});

test("시나리오 3 이미지 제출: 사진 열을 필수로 만들면 올리기 전에는 제출할 수 없고, 올리고 제출 → 채점 → xlsx와 사진 zip", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);

  const templateId = await createTemplate(page, course.id, "탐구 사진 제출", "assessment");
  await page.getByLabel("행 방식").selectOption("fixed");
  await page.getByLabel("행 수").fill("1");
  await fillColumns(page, [{ label: "설명", type: "text" }, { label: "사진", type: "image", required: true }]);
  await page.getByLabel("사진 사진 최대 장수").fill("2");
  await saveAndPublish(page);

  const context = await newGuestContext(browser, baseURL!, testInfo);
  const studentPage = await context.newPage();
  studentPage.on("dialog", (d) => void d.accept());
  try {
    await loginStudent(studentPage, student.code, course.id);
    await openGrid(studentPage, course.id, "assessment", templateId);
    await cell(studentPage, 1, "설명").fill("현미경으로 본 양파 세포");
    await studentPage.getByRole("button", { name: "제출" }).click();
    await expect(studentPage.getByTestId("submit-message")).toContainText("사진"); // 필수 사진이 없다
    const studentId = await studentIdOf(course.id, student.number);
    expect((await readEntry(templateId, studentId))!.status).toBe("draft");

    await studentPage.getByRole("button", { name: /^1번째 행 사진 \(사진 창 열기\)/ }).click();
    const photoDialog = studentPage.getByTestId("photo-dialog");
    await expect(photoDialog).toBeVisible();
    await studentPage.getByTestId("photo-pick-input").setInputFiles({ name: "양파.png", mimeType: "image/png", buffer: fixture("sample.png") });
    await expect(studentPage.getByTestId("photo-item")).toHaveCount(1);
    await photoDialog.getByRole("button", { name: "완료" }).click();
    await expectSaved(studentPage);
    await studentPage.getByRole("button", { name: "제출" }).click();
    await expect(studentPage.getByTestId("sheet-locked")).toContainText(/제출 완료 \d\d-\d\d \d\d:\d\d/);
    const entry = (await readEntry(templateId, studentId))!;
    expect(entry.status).toBe("submitted");
    expect(await readAttachments(entry.id)).toHaveLength(1);
  } finally {
    await context.close();
  }

  // 교사: 제출된 사진이 기록 화면에 보이고, 채점 완료한다
  await openEntryOf(page, course.id, templateId);
  await expect(page.getByTestId("status-label")).toHaveText("제출");
  await page.getByRole("button", { name: /^1번째 행 사진 \(사진 보기\)/ }).click();
  await expect(page.getByTestId("teacher-photo-dialog").getByRole("img", { name: "사진 1" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("teacher-photo-dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "채점 완료" }).click();
  await expect(page.getByTestId("status-label")).toHaveText("채점 완료");

  // xlsx에는 사진 이름과 zip 안의 경로가 있고, zip에는 그 사진이 들어 있다
  await page.goto(`/admin/courses/${course.id}/templates/${templateId}/entries`);
  await hydrated(page);
  const lines = await readXlsx(await fetchLink(page, "export-xlsx"));
  expect(lines[1].slice(0, 3)).toEqual([1, "학생1", "채점 완료"]);
  expect(lines[1][7]).toBe("현미경으로 본 양파 세포");
  const photoCell = String(lines[1][8]);
  expect(photoCell).toContain("양파.png");
  const zip = await JSZip.loadAsync(await fetchLink(page, "export-images"));
  const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir);
  expect(names).toHaveLength(1);
  expect(photoCell).toContain(names[0]);
  expect((await zip.files[names[0]].async("nodebuffer")).equals(fixture("sample.png"))).toBe(true);
});

async function studentIdOf(courseId: string, number: number): Promise<string> {
  const db = createTestDb();
  try {
    return (await db.student.findFirstOrThrow({ where: { courseId, number }, select: { id: true } })).id;
  } finally {
    await db.$disconnect();
  }
}
