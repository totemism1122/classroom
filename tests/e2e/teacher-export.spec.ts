import { expect, test } from "@playwright/test";
import ExcelJS from "exceljs";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { hydrated } from "./support/sheets";

// 이슈 112: 학생 기록 xlsx·사진 zip 내보내기 — 목록 화면의 옵션과 내려받기 링크, 받은 파일 열기.
// iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
test.describe.configure({ timeout: 120_000 });

const YEAR = 2086;
const TITLE = "내보내기 시험";

const schema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 1,
  columns: [
    { key: "memo", label: "소감", type: "text" },
    { key: "opinion", label: "교사 의견", type: "text", teacherOnly: true },
  ],
};

test("옵션을 고르면 링크가 바뀌고, 내려받은 xlsx를 열면 학생·상태·교사 열이 맞다. 사진이 없으면 zip은 받을 수 없다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  await addStudentsTo(course.id, [1, 2]);
  const db = createTestDb();
  let templateId: string;
  let emptyTemplateId: string;
  try {
    const template = await db.sheetTemplate.create({ data: { courseId: course.id, title: TITLE, mode: "assessment", schemaJson: schema, published: true } });
    templateId = template.id;
    const first = await db.student.findFirstOrThrow({ where: { courseId: course.id, number: 1 }, select: { id: true } });
    const now = new Date();
    const entry = await db.sheetEntry.create({
      data: { templateId, studentId: first.id, status: "submitted", dataJson: { rows: [{ id: "r1", cells: { memo: "=1+1" } }] }, teacherJson: { cells: { r1: { opinion: "잘함" } } }, lastSavedAt: now, submittedAt: now },
    });
    // 셀에 붙지 않은 업로드 한 장(사진 수는 1이라 zip 버튼은 켜지지만, 내보낼 사진은 없다)
    const id = crypto.randomUUID();
    await db.entryAttachment.create({ data: { entryId: entry.id, studentId: first.id, columnKey: "memo", rowId: "r1", storageKey: `entry/${id.slice(0, 2)}/${id}`, originalName: "a.png", mime: "image/png", size: 4, sha256: "b".repeat(64) } });
    emptyTemplateId = (await db.sheetTemplate.create({ data: { courseId: course.id, title: "사진 없는 표", mode: "assessment", schemaJson: schema, published: true } })).id;
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/templates/${templateId}/entries`);
  await hydrated(page);

  const xlsxLink = page.getByTestId("export-xlsx");
  const zipLink = page.getByTestId("export-images");
  for (const link of [xlsxLink, zipLink]) {
    await expect(link).toHaveAttribute("download", "");
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  const api = `/api/admin/courses/${course.id}/templates/${templateId}`;
  await expect(xlsxLink).toHaveAttribute("href", `${api}/export.xlsx?layout=single&teacherColumns=1&hidden=0`);
  await page.getByTestId("export-layout").selectOption("perStudent");
  await page.getByLabel("교사 열·총점 포함").uncheck();
  await page.getByLabel("삭제한 열 포함").check();
  await expect(xlsxLink).toHaveAttribute("href", `${api}/export.xlsx?layout=perStudent&teacherColumns=0&hidden=1`);
  await expect(zipLink).toHaveAttribute("href", `${api}/export-images.zip?hidden=1`);
  await page.getByTestId("export-layout").selectOption("single");
  await page.getByLabel("교사 열·총점 포함").check();
  await page.getByLabel("삭제한 열 포함").uncheck();

  // 실제 내려받기: 사전 확인을 통과한 뒤 브라우저가 파일을 받는다(download 이벤트, 파일 이름, 열 수 있는 xlsx)
  const [download] = await Promise.all([page.waitForEvent("download"), xlsxLink.click()]);
  // WebKit은 한글을 분해형으로 주거나(맥) 공백을 _로 바꿔(리눅스) 줄 수 있어 정규화·두 경우 모두 허용한다
  expect(download.suggestedFilename().normalize("NFC")).toMatch(/^.*_내보내기[ _]시험_\d{4}-\d{2}-\d{2}\.xlsx$/);
  const saved = await download.path();
  const opened = new ExcelJS.Workbook();
  await opened.xlsx.readFile(saved);
  expect(opened.worksheets[0].name).toBe(TITLE);

  // 링크의 주소에서 같은 쿠키로 받는다(WebKit 하네스는 다운로드 이벤트를 안정적으로 주지 않아 파일 저장 대신 바이트를 읽는다).
  const href = (await xlsxLink.getAttribute("href"))!;
  const received = await page.evaluate(async (url) => {
    const res = await fetch(url);
    return { status: res.status, type: res.headers.get("content-type"), disposition: res.headers.get("content-disposition"), bytes: Array.from(new Uint8Array(await res.arrayBuffer())) };
  }, href);
  expect(received.status).toBe(200);
  expect(received.type).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  expect(received.disposition).toMatch(/^attachment; filename="[^"]*\.xlsx"; filename\*=UTF-8''/);
  expect(decodeURIComponent(received.disposition!.split("filename*=UTF-8''")[1])).toContain(TITLE);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(received.bytes) as never);
  const sheet = workbook.worksheets[0];
  expect(sheet.name).toBe(TITLE);
  const lines: unknown[][] = [];
  sheet.eachRow((row) => lines.push((row.values as unknown[]).slice(1)));
  expect(lines[0]).toEqual(["번호", "이름", "상태", "마지막 저장 시각", "제출 시각", "총점", "행", "소감", "교사 의견"]);
  expect(lines[1].slice(0, 3)).toEqual([1, "학생1", "제출"]);
  expect(lines[1].slice(7)).toEqual(["=1+1", "잘함"]);
  expect(lines[2].slice(0, 3)).toEqual([2, "학생2", "미작성"]);

  // 내보낼 사진이 없으면 사전 확인이 문구로 알리고 내려받지 않는다
  await zipLink.click();
  await expect(page.getByTestId("panel-message")).toHaveText("표에 붙은 사진이 없습니다.");

  // 올린 사진이 하나도 없는 템플릿은 zip 버튼이 잠겨 있다
  await page.goto(`/admin/courses/${course.id}/templates/${emptyTemplateId}/entries`);
  await hydrated(page);
  await expect(page.getByTestId("export-images")).toBeDisabled();
});
