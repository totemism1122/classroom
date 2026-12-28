// 수행평가 과제별 마감의 자료(ADR 0027). 판정은 rules.ts의 isBeforeDeadline이 하고 여기는 마감·연장을 읽고 쓰기만 한다.
// 학생별 연장 표(sheet_due_extensions)는 access 모듈만 만진다(tests/unit/access-time-static.test.ts). 학생 데이터라 학생 조회는 세션 학생의 studentId를,
// 교사 조회·쓰기는 `template: { courseId, course: { teacherId } }`를 건다(절대 규칙 2).

import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { assertWritable, loadOwnCourse } from "@/modules/courses/scope";
import { effectiveDeadline, type Deadline } from "./rules";

type Client = Pick<Prisma.TransactionClient, "sheetTemplate" | "sheetDueExtension">;

/** 이 학생의 과제 하나의 마감 자료. 쓰기 트랜잭션은 템플릿 행을 잠근 뒤에 부른다. */
export async function loadDeadline(client: Client, courseId: string, studentId: string, templateId: string): Promise<Deadline> {
  return (await loadDeadlines(client, courseId, studentId, [templateId])).get(templateId) ?? { dueAt: null, extendedUntil: null };
}

/** 여러 과제의 마감 자료. 마감이 있는 과제만 담긴다. */
export async function loadDeadlines(client: Client, courseId: string, studentId: string, templateIds: readonly string[]): Promise<Map<string, Deadline>> {
  const rows = await client.sheetTemplate.findMany({
    where: { id: { in: [...templateIds] }, courseId, dueAt: { not: null } },
    select: { id: true, dueAt: true, extensions: { where: { studentId }, select: { untilAt: true } } },
  });
  return new Map(rows.map((row) => [row.id, { dueAt: row.dueAt, extendedUntil: row.extensions[0]?.untilAt ?? null }]));
}

/** 학생 access 응답의 `deadlines`: 게시·미보관 과제의 내 실제 마감(ADR 0027 6절). 탭이 닫혔는지는 호출부가 본다. */
export async function studentDeadlines(courseId: string, studentId: string): Promise<Record<string, string>> {
  const rows = await db.sheetTemplate.findMany({
    where: { courseId, published: true, archivedAt: null, dueAt: { not: null } },
    select: { id: true, dueAt: true, extensions: { where: { studentId }, select: { untilAt: true } } },
  });
  return Object.fromEntries(rows.map((row) => [row.id, effectiveDeadline({ dueAt: row.dueAt, extendedUntil: row.extensions[0]?.untilAt ?? null })!.toISOString()]));
}

/** 교사 화면: 내 강좌 템플릿의 학생별 연장 시각. */
export async function listExtensions(teacherId: string, courseId: string, templateId: string): Promise<Map<string, Date>> {
  const rows = await db.sheetDueExtension.findMany({ where: { templateId, template: { courseId, course: { teacherId } } }, select: { studentId: true, untilAt: true } });
  return new Map(rows.map((row) => [row.studentId, row.untilAt]));
}

/** 연장을 쓰고 감사 `sheet.extend`를 남긴다(target은 학생 id). 호출부가 템플릿을 FOR UPDATE로 잠그고 소유를 확인한 트랜잭션에서 부른다. */
export async function writeExtension(
  tx: Prisma.TransactionClient,
  input: { teacherId: string; courseId: string; templateId: string; studentId: string; studentNumber: number; until: Date },
): Promise<void> {
  const { teacherId, courseId, templateId, studentId, studentNumber, until } = input;
  await tx.sheetDueExtension.upsert({
    where: { templateId_studentId: { templateId, studentId } },
    create: { templateId, studentId, untilAt: until },
    update: { untilAt: until },
  });
  await record({ actorType: "teacher", actorId: teacherId, courseId, action: "sheet.extend", target: studentId, meta: { templateId, studentNumber, until: until.toISOString() } }, tx);
}

/** 템플릿 행을 소유 교사의 조건으로 FOR UPDATE 잠근다. 내 강좌의 템플릿이 아니면 404. */
async function lockTeacherTemplate(tx: Prisma.TransactionClient, teacherId: string, courseId: string, templateId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT t.id FROM sheet_templates t JOIN courses c ON c.id = t.course_id
    WHERE t.id = ${templateId}::uuid AND t.course_id = ${courseId}::uuid AND c.teacher_id = ${teacherId}::uuid FOR UPDATE OF t`;
  if (rows.length !== 1) throw new HttpError(404, "템플릿을 찾을 수 없습니다.");
}

/** 학생 한 명의 연장을 준다(덮어쓴다). 이 강좌의 활성 학생이 아니면 404, 마감이 없는 템플릿은 409. */
export async function setExtension(teacherId: string, courseId: string, templateId: string, studentId: string, until: Date): Promise<{ studentId: string; until: string }> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await db.$transaction(async (tx) => {
    await lockTeacherTemplate(tx, teacherId, courseId, templateId);
    const student = await tx.student.findFirst({ where: { id: studentId, courseId, status: "active", course: { teacherId } }, select: { number: true } });
    if (!student) throw new HttpError(404, "학생을 찾을 수 없습니다.");
    const template = await tx.sheetTemplate.findFirstOrThrow({ where: { id: templateId, courseId }, select: { dueAt: true } });
    if (template.dueAt === null) throw new HttpError(409, "마감이 없는 과제입니다. 먼저 마감을 정하세요.", "no_deadline");
    await writeExtension(tx, { teacherId, courseId, templateId, studentId, studentNumber: student.number, until });
  });
  return { studentId, until: until.toISOString() };
}

/** 연장을 취소한다. 이동·비활성 학생의 것도 지운다. 없으면 아무것도 하지 않는다. */
export async function removeExtension(teacherId: string, courseId: string, templateId: string, studentId: string): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await db.$transaction(async (tx) => {
    await lockTeacherTemplate(tx, teacherId, courseId, templateId);
    const owned = { templateId, studentId, template: { courseId, course: { teacherId } } };
    const found = await tx.sheetDueExtension.findFirst({ where: owned, select: { student: { select: { number: true } } } });
    if (!found) return;
    await tx.sheetDueExtension.deleteMany({ where: owned });
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "sheet.extend_cancel", target: studentId, meta: { templateId, studentNumber: found.student.number } }, tx);
  });
}

/** 마감을 지운 템플릿의 연장을 모두 지운다(다시 정했을 때 옛 연장이 살아나지 않게). 템플릿을 잠근 트랜잭션에서 부른다. */
export async function clearExtensions(tx: Prisma.TransactionClient, teacherId: string, courseId: string, templateId: string): Promise<void> {
  await tx.sheetDueExtension.deleteMany({ where: { templateId, template: { courseId, course: { teacherId } } } });
}
