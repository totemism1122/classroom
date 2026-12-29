import { expect, test } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext, tryStudentLogin } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";
import { loginStudent, openGrid, seedSheetCourse } from "./support/sheets";

// 수행평가·포트폴리오 템플릿 교사 화면 E2E (이슈 106, ADR 0022). iPad 1024×768과 크롬북 1366×768 모두에서 돈다.
// 학생 그리드는 이슈 108이므로 학생 쪽은 목록 API로 보이는지만 확인한다.

test.describe.configure({ timeout: 150_000 });

const YEAR = 2088;

type StudentTemplates = { templates: { id: string; title: string; columns: { key: string; label: string; teacherOnly?: boolean }[] }[] };

test("교사가 템플릿을 만들고 열을 추가해 미리보기·저장·게시하면 학생 목록에 나오고, 보관하면 빠지며 복원하면 돌아온다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);

  // 강좌 목록의 진입점에서 템플릿 목록으로
  await page.goto("/admin/courses");
  await page.getByRole("link", { name: `${course.subject} 1학년 1반 수행평가·포트폴리오 템플릿` }).click();
  await page.waitForURL(/\/templates$/);
  await expect(page.getByText("아직 템플릿이 없습니다")).toBeVisible();

  // 새로 만들기 → 편집기
  await page.getByRole("button", { name: "새로 만들기" }).click();
  await page.getByLabel("새 템플릿 제목").fill("1학기 수행평가");
  await page.getByRole("button", { name: "만들고 편집하기" }).click();
  await page.waitForURL(/\/templates\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name: "1학기 수행평가", level: 1 })).toBeVisible();
  await expect(page.getByTestId("template-status")).toContainText("저장된 버전 1 · 비공개");

  // 열 추가: 이름 없는 열은 오류가 그 열 옆에 보이고 저장이 꺼진다
  const save = page.getByRole("button", { name: "저장", exact: true });
  await page.getByRole("button", { name: "열 추가" }).click();
  await expect(page.getByTestId("column-card")).toHaveCount(2);
  await expect(page.getByTestId("column-card").nth(1).getByTestId("column-errors")).toContainText("라벨");
  await expect(save).toBeDisabled();

  await page.getByLabel("2번째 열 이름").fill("점수");
  await page.getByLabel("점수 교사 전용").check();
  await page.getByLabel("점수 유형").selectOption("number");
  await page.getByLabel("점수 최댓값").fill("10");
  await expect(page.getByTestId("column-errors")).toHaveCount(0);

  // 첫 열의 이름과 필수, 세 번째 열은 선택 유형(선택지 없으면 오류) 뒤 선택지를 채운다
  await page.getByLabel("1번째 열 이름").fill("풀이");
  await page.getByLabel("풀이 필수").check();
  await page.getByRole("button", { name: "열 추가" }).click();
  await page.getByLabel("3번째 열 이름").fill("결과");
  await page.getByLabel("결과 유형").selectOption("select");
  await expect(page.getByTestId("column-card").nth(2).getByTestId("column-errors")).toContainText("선택지");
  await page.getByLabel("결과 선택지").fill("정답\n오답");
  await expect(page.getByTestId("column-errors")).toHaveCount(0);

  // 순서: 결과를 위로 → 풀이·결과·점수
  await page.getByRole("button", { name: "결과 위로" }).click();
  const preview = page.getByTestId("template-preview");
  // 교사 전용 열은 학생 시점 미리보기 표에 없고 아래에 따로 적힌다(결정 L)
  await expect(preview.getByRole("columnheader")).toHaveText([/#/, /풀이/, /결과/]);
  await expect(preview.getByTestId("teacher-columns")).toContainText("점수");
  await expect(preview.getByRole("columnheader", { name: /풀이/ })).toContainText("*");
  await page.getByLabel("행 수").fill("3");
  await expect(preview.getByRole("row")).toHaveCount(1 + 3);

  // 저장: 버전이 올라간다. 게시 전에는 학생 목록이 비어 있다
  await save.click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다. 버전 2");
  await expect(page.getByTestId("template-status")).toContainText("저장된 버전 2");
  const studentLogin = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(studentLogin.ok).toBe(true);
  const listUrl = `/api/courses/${course.id}/templates`;
  expect(((await pageFetch(studentLogin.page, listUrl)).body as StudentTemplates).templates).toEqual([]);

  // 게시
  await page.getByRole("button", { name: "게시", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("학생에게 게시했습니다");
  const published = ((await pageFetch(studentLogin.page, listUrl)).body as StudentTemplates).templates;
  expect(published).toHaveLength(1);
  expect(published[0].title).toBe("1학기 수행평가");
  expect(published[0].columns.map((c) => [c.label, Boolean(c.teacherOnly)])).toEqual([["풀이", false], ["결과", false]]); // 교사 전용 열 "점수"는 학생에게 정의도 가지 않는다(결정 L)

  // DB: 이 강좌의 템플릿, 문서의 version은 2
  const db = createTestDb();
  try {
    const row = await db.sheetTemplate.findFirstOrThrow({ where: { courseId: course.id } });
    expect(row).toMatchObject({ title: "1학기 수행평가", mode: "assessment", version: 2, published: true, archivedAt: null });
    expect((row.schemaJson as { version: number; rowCount: number }).version).toBe(2);
  } finally {
    await db.$disconnect();
  }

  // 보관하면 학생 목록에서 빠지고 보관함에 보이며, 복원하면 돌아온다(게시 상태는 그대로)
  await page.getByRole("button", { name: "보관", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("보관했습니다");
  expect(((await pageFetch(studentLogin.page, listUrl)).body as StudentTemplates).templates).toEqual([]);
  await page.goto(`/admin/courses/${course.id}/templates`);
  await expect(page.getByTestId("template-row")).toHaveCount(0);
  await page.getByRole("tab", { name: /보관함/ }).click();
  const archivedRow = page.getByTestId("template-row").filter({ hasText: "1학기 수행평가" });
  await expect(archivedRow.getByTestId("template-state")).toHaveText("보관됨");
  await archivedRow.getByRole("button", { name: "1학기 수행평가 복원" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("복원했습니다");
  expect(((await pageFetch(studentLogin.page, listUrl)).body as StudentTemplates).templates).toHaveLength(1);
  await studentLogin.page.close();
});

test("학생 기록이 있는 템플릿은 종류 변경이 막히고 삭제는 보관을 권하며, 복제는 새 비공개 템플릿을 만든다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  await addStudentsTo(course.id, [1]);
  const db = createTestDb();
  let templateId: string;
  try {
    const student = await db.student.findFirstOrThrow({ where: { courseId: course.id, number: 1 } });
    const schema = { version: 1, mode: "assessment", layout: "rows", rowMode: "fixed", rowCount: 3, columns: [{ key: "memo", label: "메모", type: "text" }] };
    const template = await db.sheetTemplate.create({ data: { courseId: course.id, title: "기록 있는 표", mode: "assessment", schemaJson: schema, published: true } });
    templateId = template.id;
    await db.sheetEntry.create({ data: { templateId, studentId: student.id, status: "draft", dataJson: { rows: [{ id: "r1", cells: { memo: "안녕" } }] }, lastSavedAt: new Date() } });
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/templates/${templateId}`);

  // 종류 변경 불가, 행 수 감소는 오류와 안내, 늘리기는 허용
  await expect(page.getByRole("status").filter({ hasText: "학생 기록이 1건 있습니다" })).toBeVisible();
  await expect(page.getByLabel("종류")).toBeDisabled();
  await page.getByLabel("행 수").fill("2");
  await expect(page.getByTestId("general-errors")).toContainText("복제해 새로 만드세요");
  await expect(page.getByRole("button", { name: "저장", exact: true })).toBeDisabled();
  await page.getByLabel("행 수").fill("4");
  await expect(page.getByTestId("general-errors")).toHaveCount(0);
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다. 버전 2");

  // 삭제는 409이고 보관을 권한다
  await page.getByRole("button", { name: "삭제", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "지우기" })).toBeDisabled();
  await expect(dialog).toContainText("지울 수 없습니다");
  await dialog.getByRole("button", { name: "보관하기" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("보관했습니다");
  await expect(page.getByTestId("template-status")).toContainText("보관됨");

  // 복제: 새 템플릿(비공개, 버전 1, 기록 없음)이 열리고 원본은 그대로
  await page.getByRole("button", { name: "복제", exact: true }).click();
  await page.waitForURL((url) => /\/templates\/[0-9a-f-]{36}$/.test(url.pathname) && !url.pathname.endsWith(templateId));
  await expect(page.getByRole("heading", { name: "기록 있는 표 (복사)", level: 1 })).toBeVisible();
  await expect(page.getByTestId("template-status")).toContainText("저장된 버전 1 · 비공개 · 학생 기록 0건");
  await expect(page.getByLabel("종류")).toBeEnabled();
});

test("교사가 적은 제출 확인 문구가 학생의 확인창 맨 위에 보이고 고정 안내는 남는다(ADR 0036)", async ({ page, browser, baseURL }, info) => {
  const seed = await seedSheetCourse();
  await loginAsTeacher(page, seed.teacher);
  await page.goto(`/admin/courses/${seed.courseId}/templates/${seed.assessmentId}`);
  await page.getByLabel("제출 확인 문구").fill("이름을 확인했나요?");
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toContainText("저장했습니다");

  const context = await newGuestContext(browser, baseURL!, info);
  const student = await context.newPage();
  await loginStudent(student, seed.students[0].code, seed.courseId);
  await openGrid(student, seed.courseId, "assessment", seed.assessmentId);
  await student.getByLabel("1번째 행 이름", { exact: true }).fill("홍길동");
  const asked: string[] = [];
  student.on("dialog", (d) => {
    asked.push(d.message());
    void d.dismiss();
  });
  await student.getByRole("button", { name: "제출" }).click();
  await expect.poll(() => asked).toHaveLength(1);
  expect(asked[0]).toBe("이름을 확인했나요?\n\n제출하면 선생님이 재작성을 허용하기 전에는 고칠 수 없습니다. 제출할까요?");
  await context.close();
});

