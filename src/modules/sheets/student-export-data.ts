import { db } from "@/lib/db";
import { courseLabel, formatSeoulDateTime } from "@/lib/format";
import { HttpError } from "@/lib/errors";
import { now } from "@/lib/time";
import { isUnanswered, UNANSWERED_LABEL } from "@/modules/ai/constants";
import { listAllMyMessages } from "@/modules/ai/service";
import { idsOf } from "./attachment-cells";
import { fixedRowIds, isObservationSheet, studentColumns } from "./cells";
import { closedSheetTabs } from "./closed-tabs";
import { dataOf, notesVisible, schemaOf } from "./entries";
import { imageName, type ExportImage } from "./export-data";
import { applyPresets, loadProblemStates, presentProblemCells, problemRefIds, type ProblemStates } from "./problem-cells";
import { statusLabel } from "./teacher-entries";
import type { SheetColumn } from "./types";

// 학생 본인의 "내 작성 자료" 모으기(ADR 0028 7절). 모든 조회에 세션의 studentId를 건다(절대 규칙 2). 읽기만 한다.
// 화면에서 볼 수 있는 것을 넘지 않는다: 학생 열(studentColumns)만, 메모는 notesVisible, 문항 칸은 presentProblemCells. 점수·교사 값·제출 이력은 읽지 않는다.

export type MyRow = { cells: Record<string, unknown>; notes: Record<string, string>; images: Record<string, ExportImage[]> };

export type MySheet = {
  title: string;
  courseLabel: string;
  status: string;
  /** 서울 기준 `YYYY-MM-DD HH:mm`, 없으면 null */
  lastSavedAt: string | null;
  submittedAt: string | null;
  columns: SheetColumn[];
  rows: MyRow[];
};

export type MyWork = {
  number: number;
  name: string | null;
  courseLabel: string;
  sheets: MySheet[];
  /** 게시를 내려 뺀 과제 수 */
  unpublished: number;
  /** 지금 닫혀 있어 뺀 수행평가가 있다 */
  closed: boolean;
  chats: { thread: number; courseLabel: string; at: string; role: "user" | "assistant"; content: string }[];
};

const seoul = (date: Date) => formatSeoulDateTime(date.toISOString());
const COURSE_LABEL_FIELDS = { subject: true, grade: true, classNo: true } as const;

export async function loadMyWork(studentId: string): Promise<MyWork> {
  const me = await db.student.findUnique({ where: { id: studentId }, select: { number: true, name: true, course: { select: COURSE_LABEL_FIELDS } } });
  if (!me) throw new HttpError(403, "접근 권한이 없습니다.");
  const entries = await db.sheetEntry.findMany({
    where: { studentId },
    orderBy: [{ template: { createdAt: "asc" } }, { templateId: "asc" }],
    select: {
      id: true,
      status: true,
      dataJson: true,
      lastSavedAt: true,
      submittedAt: true,
      template: { select: { title: true, mode: true, schemaJson: true, published: true, courseId: true, course: { select: COURSE_LABEL_FIELDS } } },
    },
  });
  // 관찰기록 표는 교사의 기록이라 학생 화면에 없다. 게시를 내린 과제는 제목·열 이름이 교사 내용이라 빼고 수만 알린다.
  const shown = entries.filter((e) => !isObservationSheet(schemaOf(e.template)));
  const published = shown.filter((e) => e.template.published);

  // 시간표는 그 과제가 속한 강좌의 것이다(이동 전 강좌 포함).
  const at = now();
  const closedByCourse = new Map(
    await Promise.all([...new Set(published.map((e) => e.template.courseId))].map(async (id) => [id, await closedSheetTabs(id, at)] as const)),
  );
  const open = published.filter((e) => !closedByCourse.get(e.template.courseId)!.includes(e.template.mode));

  const entryIds = open.map((e) => e.id);
  const notes = await db.cellNote.findMany({
    where: { studentId, entryId: { in: open.filter((e) => notesVisible(e.template.mode, e.status)).map((e) => e.id) } },
    select: { entryId: true, rowId: true, columnKey: true, body: true },
  });
  const attachments = await db.entryAttachment.findMany({
    where: { studentId, entryId: { in: entryIds } },
    select: { id: true, entryId: true, originalName: true, mime: true, storageKey: true },
  });
  const noteOf = new Map(notes.map((n) => [`${n.entryId}:${n.rowId}:${n.columnKey}`, n.body]));
  const attachmentOf = new Map(attachments.map((a) => [`${a.entryId}:${a.id}`, a]));

  const states = new Map<string, ProblemStates>();
  for (const courseId of new Set(open.map((e) => e.template.courseId))) {
    const ids = open.filter((e) => e.template.courseId === courseId).flatMap((e) => problemRefIds(schemaOf(e.template), [dataOf(e)]));
    states.set(courseId, await loadProblemStates(db, courseId, [...new Set(ids)]));
  }

  const sheets = open.map((entry, index): MySheet => {
    const schema = schemaOf(entry.template);
    const columns = studentColumns(schema);
    const data = applyPresets(schema, dataOf(entry));
    const byRow = new Map((data.rows ?? []).map((r) => [r.id, r.cells]));
    const rowIds = fixedRowIds(schema) ?? (data.rows ?? []).map((r) => r.id);
    const prefix = String(index + 1).padStart(2, "0");
    const rows = rowIds.map((rowId, i): MyRow => {
      const stored = byRow.get(rowId) ?? {};
      const visible = Object.fromEntries(columns.filter((c) => c.key in stored).map((c) => [c.key, stored[c.key]]));
      const images: Record<string, ExportImage[]> = {};
      for (const { key } of columns.filter((c) => c.type === "image")) {
        const files = idsOf(stored[key]).flatMap((id) => attachmentOf.get(`${entry.id}:${id}`) ?? []);
        if (files.length > 0) images[key] = files.map((a, n) => ({ name: a.originalName, path: imageName(prefix, i + 1, key, n + 1, a.mime), storageKey: a.storageKey }));
      }
      return {
        cells: presentProblemCells(schema, visible, states.get(entry.template.courseId)!),
        notes: Object.fromEntries(columns.flatMap((c) => (noteOf.has(`${entry.id}:${rowId}:${c.key}`) ? [[c.key, noteOf.get(`${entry.id}:${rowId}:${c.key}`)!]] : []))),
        images,
      };
    });
    return {
      title: entry.template.title,
      courseLabel: courseLabel(entry.template.course),
      status: statusLabel(entry.template.mode, false, entry.status),
      lastSavedAt: entry.lastSavedAt ? seoul(entry.lastSavedAt) : null,
      submittedAt: entry.submittedAt ? seoul(entry.submittedAt) : null,
      columns,
      rows,
    };
  });

  const messages = await listAllMyMessages(studentId);
  const threads = [...new Set(messages.map((m) => m.threadId))];
  return {
    number: me.number,
    name: me.name,
    courseLabel: courseLabel(me.course),
    sheets,
    unpublished: shown.length - published.length,
    closed: published.length > open.length,
    // 답 없는 질문 뒤에는 표시 줄을 더한다(저장 자료는 그대로).
    chats: messages.flatMap((m, i) => {
      const chat = { thread: threads.indexOf(m.threadId) + 1, courseLabel: courseLabel(m.course), at: seoul(m.createdAt), role: m.role, content: m.content };
      return isUnanswered(messages, i) ? [chat, { ...chat, at: "", role: "assistant" as const, content: UNANSWERED_LABEL }] : [chat];
    }),
  };
}
