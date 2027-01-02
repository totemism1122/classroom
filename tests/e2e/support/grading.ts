import type { Page } from "@playwright/test";
import { createTestDb } from "../../db/helpers";
import { loginAsTeacher } from "./admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./fixtures";
import { hydrated } from "./sheets";

// 채점 화면 시험(이슈 361·363)이 나눠 쓰는 표·진입·답 없는 요청. 학년도는 spec마다 다르게 준다.

export const gradingSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 1,
  columns: [
    { key: "memo", label: "소감", type: "text" },
    { key: "opinion", label: "교사 의견", type: "text", teacherOnly: true },
    { key: "pt", label: "항목 점수", type: "number", teacherOnly: true },
  ],
};

const ONE_ROW = [{ id: "r1", cells: { memo: "사과" } }];

/** 학생 `numbers`가 각자 제출한 표. 첫 학생의 엔트리를 돌려준다. */
export async function seedSubmitted(courseId: string, schemaJson: object, numbers: number[] = [1], rows: object[] = ONE_ROW) {
  await addStudentsTo(courseId, numbers);
  const db = createTestDb();
  const template = await db.sheetTemplate.create({ data: { courseId, title: "집계 표", mode: "assessment", schemaJson, published: true } });
  const students = await db.student.findMany({ where: { courseId }, orderBy: { number: "asc" } });
  const entries = [];
  for (const student of students) {
    entries.push(await db.sheetEntry.create({ data: { templateId: template.id, studentId: student.id, status: "submitted", dataJson: { rows }, lastSavedAt: new Date(), submittedAt: new Date() } }));
  }
  await db.$disconnect();
  return { template, entry: entries[0] };
}

/** 학생 표 하나의 채점 화면을 연다. */
export async function openGrading(page: Page, year: number, numbers: number[] = [1], { schema = gradingSchema, rows }: { schema?: object; rows?: object[] } = {}) {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(year));
  const { template, entry } = await seedSubmitted(course.id, schema, numbers, rows);
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/templates/${template.id}/entries/${entry.id}`);
  await hydrated(page);
  const dialog = page.getByTestId("note-dialog");
  return { entry, dialog, box: dialog.getByRole("textbox") };
}

export const ENTRY_URL = /\/api\/admin\/courses\/[^/]+\/entries\/[^/]+$/;

/** 다음 요청 하나(`method`를 주면 그 방식의 것)에 답하지 않는다. `processed`면 서버는 받아 처리한다. `sent`는 그 요청이 간 뒤에 풀린다. */
export async function neverAnswer(page: Page, url: string | RegExp, processed = false, method?: string) {
  let arrived!: () => void;
  const sent = new Promise<void>((resolve) => (arrived = resolve));
  let used = false;
  await page.route(url, async (route) => {
    if (used || (method && route.request().method() !== method)) return route.fallback();
    used = true;
    if (processed) await route.fetch();
    arrived();
  });
  return { sent };
}

/** `act`로 요청을 보내고 답이 오지 않은 채 쓰기 제한(15초)을 넘긴다. 시계는 page.clock이 설치돼 있어야 한다. */
export async function timeOut(page: Page, held: { sent: Promise<void> }, act: () => Promise<unknown>) {
  await act();
  await held.sent;
  await page.clock.fastForward(16_000);
}
