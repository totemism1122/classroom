import { db } from "@/lib/db";
import { courseLabel, formatSeoulDateTime } from "@/lib/format";
import { loadOwnCourse } from "@/modules/courses/scope";
import { idsOf } from "./attachment-cells";
import { fixedRowIds } from "./cells";
import { dataOf, schemaOf } from "./entries";
import { applyPresets, loadProblemStates, presentTeacherProblemCells, problemRefIds } from "./problem-cells";
import { listTemplateEntries, teacherOf, templateNotFound } from "./teacher-entries";
import type { SheetColumn, TemplateSchema } from "./types";

// xlsx·사진 zip 내보내기의 데이터 모으기(이슈 112, ADR 0022 2절 '이슈 112' 판단). 두 내보내기가 같은 결과를 보도록 여기서 한 번 모은다.
// 모든 조회는 소유자 조건 `template: { courseId, course: { teacherId } }`를 건다(절대 규칙 2, owner도 마찬가지). 읽기만 한다.

export type ExportOptions = { layout: "single" | "perStudent"; teacherColumns: boolean; hidden: boolean };

export type ExportImage = { name: string; /** zip 안 이름(xlsx의 사진 셀 문구와 같다) */ path: string; storageKey: string };

export type ExportRow = {
  /** 행 id(고정 행 r1…, 가변 행 uuid). 엔트리가 없는 학생의 빈 행은 null */
  rowId: string | null;
  /** 고정·가변 행의 번호(1부터). 학생이 지운 가변 행은 '삭제된 행', 엔트리가 없으면 빈 문자열 */
  label: number | string;
  /** 포함된 학생 열의 값(problem_ref는 교사 보기 값) */
  cells: Record<string, unknown>;
  /** 포함된 teacherOnly 열의 값 */
  teacher: Record<string, unknown>;
  /** 열 key → 메모 */
  notes: Record<string, string>;
  /** 열 key → 사진 */
  images: Record<string, ExportImage[]>;
};

export type ExportStudent = {
  studentId: string;
  /** 엔트리가 없으면 null */
  entryId: string | null;
  version: number;
  number: number;
  name: string | null;
  /** 상태 열에 쓰는 문구(이동·비활성 표시 포함) */
  status: string;
  score: number | null;
  /** 서울 기준 `YYYY-MM-DD HH:mm`, 없으면 null */
  lastSavedAt: string | null;
  submittedAt: string | null;
  rows: ExportRow[];
};

export type ExportData = {
  courseLabel: string;
  templateTitle: string;
  observation: boolean;
  sheetName: string | undefined;
  options: ExportOptions;
  /** 내보내는 열(스키마 순서). 숨긴 열은 hidden 옵션일 때만, teacherOnly 열은 teacherColumns 옵션일 때만 */
  columns: SheetColumn[];
  students: ExportStudent[];
};

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const pad = (n: number) => String(n).padStart(2, "0");

/** 교사 열 포함 기본값: 스키마의 export 설정, 없으면 포함(교사 본인 강좌의 내보내기). */
export const defaultTeacherColumns = (schema: TemplateSchema): boolean => schema.export?.includeTeacherColumns ?? true;

export function exportColumns(schema: TemplateSchema, options: Pick<ExportOptions, "teacherColumns" | "hidden">): SheetColumn[] {
  return schema.columns.filter((c) => (options.hidden || !c.hidden) && (!c.teacherOnly || options.teacherColumns));
}

export const imageName = (prefix: string, rowNo: number, key: string, n: number, mime: string) => `${prefix}_${rowNo}_${key}_${n}.${EXT[mime] ?? "bin"}`;

/** 이 템플릿에 학생이 올린 사진 수(화면이 zip 버튼을 켤지 정한다. 셀에 안 붙은 업로드도 세므로 대략의 값이고, 확정은 `?check=1`이 한다). */
export const countTemplatePhotos = (teacherId: string, courseId: string, templateId: string): Promise<number> =>
  db.entryAttachment.count({ where: { entry: { templateId, template: { courseId, course: { teacherId } } } } });

export async function loadExport(teacherId: string, courseId: string, templateId: string, requested: Omit<ExportOptions, "teacherColumns"> & { teacherColumns: boolean | null }): Promise<ExportData> {
  const course = await loadOwnCourse(teacherId, courseId);
  const template = await db.sheetTemplate.findFirst({ where: { id: templateId, courseId, course: { teacherId } }, select: { title: true, schemaJson: true } });
  if (!template) throw templateNotFound();
  const schema = schemaOf(template);
  const options: ExportOptions = { ...requested, teacherColumns: requested.teacherColumns ?? defaultTeacherColumns(schema) };
  const columns = exportColumns(schema, options);
  const studentKeys = new Set(columns.filter((c) => !c.teacherOnly).map((c) => c.key));
  const teacherKeys = new Set(columns.filter((c) => c.teacherOnly).map((c) => c.key));
  const imageKeys = new Set(columns.filter((c) => c.type === "image").map((c) => c.key));

  const { template: listed, entries: list } = await listTemplateEntries(teacherId, courseId, templateId);
  const scope = { templateId, template: { courseId, course: { teacherId } } };
  const entries = await db.sheetEntry.findMany({ where: scope, select: { id: true, studentId: true, dataJson: true, teacherJson: true } });
  const byStudent = new Map(entries.map((e) => [e.studentId, e]));
  const entryIds = entries.map((e) => e.id);

  const notes = studentKeys.size === 0 ? [] : await db.cellNote.findMany({
    where: { entryId: { in: entryIds }, entry: scope, columnKey: { in: [...studentKeys] } },
    select: { entryId: true, rowId: true, columnKey: true, body: true },
  });
  const states = await loadProblemStates(db, courseId, problemRefIds(schema, entries.map(dataOf)));
  const attachments = imageKeys.size === 0 ? [] : await db.entryAttachment.findMany({
    where: { entryId: { in: entryIds }, entry: scope, columnKey: { in: [...imageKeys] } },
    select: { id: true, entryId: true, studentId: true, originalName: true, mime: true, storageKey: true },
  });
  const attachmentOf = new Map(attachments.map((a) => [`${a.entryId}:${a.studentId}:${a.id}`, a]));

  const noteOf = new Map(notes.map((n) => [`${n.entryId}:${n.rowId}:${n.columnKey}`, n.body]));
  const usedPrefixes = new Map<string, number>();
  const students = list.map((item): ExportStudent => {
    const base = pad(item.number);
    const seen = usedPrefixes.get(base) ?? 0;
    usedPrefixes.set(base, seen + 1);
    const prefix = seen === 0 ? base : `${base}-${seen + 1}`; // 번호가 겹치는 이동·비활성 학생

    const entry = item.entryId === null ? null : byStudent.get(item.studentId) ?? null;
    const note = item.movedAway ? "다른 강좌로 이동" : item.inactive ? "비활성" : null;
    const student: ExportStudent = {
      studentId: item.studentId,
      entryId: item.entryId,
      version: item.version,
      number: item.number,
      name: item.name,
      status: note ? `${item.label} (${note})` : item.label,
      score: item.score,
      lastSavedAt: item.lastSavedAt ? formatSeoulDateTime(item.lastSavedAt) : null,
      submittedAt: item.submittedAt ? formatSeoulDateTime(item.submittedAt) : null,
      rows: [],
    };
    if (!entry) {
      student.rows.push({ rowId: null, label: "", cells: {}, teacher: {}, notes: {}, images: {} });
      return student;
    }

    const data = applyPresets(schema, dataOf(entry)); // 교사가 지정한 문항도 학생이 고른 것처럼 요약으로 나간다(사용자 결정 T)
    const teacherCells = teacherOf(entry).cells ?? {};
    const dataRows = new Map((data.rows ?? []).map((r) => [r.id, r.cells]));
    const present = fixedRowIds(schema) ?? (data.rows ?? []).map((r) => r.id);
    // 학생이 지운 가변 행에 남은 교사 값·메모(교사 화면의 '삭제된 행')
    const removed = schema.rowMode === "growable"
      ? [...new Set([
          ...Object.entries(teacherCells).filter(([, cells]) => Object.keys(cells).some((k) => teacherKeys.has(k))).map(([id]) => id),
          ...notes.filter((n) => n.entryId === entry.id).map((n) => n.rowId),
        ])].filter((id) => !dataRows.has(id)).sort()
      : [];

    const build = (rowId: string, label: number | string, rowNo: number): ExportRow => {
      const shown = presentTeacherProblemCells(schema, Object.fromEntries(Object.entries(dataRows.get(rowId) ?? {}).filter(([k]) => studentKeys.has(k))), states);
      const images: Record<string, ExportImage[]> = {};
      for (const key of imageKeys) {
        const files = idsOf((dataRows.get(rowId) ?? {})[key]).flatMap((id) => attachmentOf.get(`${entry.id}:${entry.studentId}:${id}`) ?? []);
        if (files.length > 0) images[key] = files.map((a, i) => ({ name: a.originalName, path: imageName(prefix, rowNo, key, i + 1, a.mime), storageKey: a.storageKey }));
      }
      return {
        rowId,
        label,
        cells: shown,
        teacher: Object.fromEntries(Object.entries(teacherCells[rowId] ?? {}).filter(([k]) => teacherKeys.has(k))),
        notes: Object.fromEntries([...studentKeys].flatMap((k) => (noteOf.has(`${entry.id}:${rowId}:${k}`) ? [[k, noteOf.get(`${entry.id}:${rowId}:${k}`)!]] : []))),
        images,
      };
    };
    present.forEach((id, i) => student.rows.push(build(id, i + 1, i + 1)));
    removed.forEach((id) => student.rows.push(build(id, "삭제된 행", 0)));
    if (student.rows.length === 0) student.rows.push({ rowId: null, label: "", cells: {}, teacher: {}, notes: {}, images: {} });
    return student;
  });

  return { courseLabel: courseLabel(course), templateTitle: listed.title, observation: listed.observation, sheetName: schema.export?.sheetName, options, columns, students };
}
