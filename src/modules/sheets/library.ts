import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { assertWritable, loadOwnCourse, lockCourse } from "@/modules/courses/scope";
import { LIBRARY_COURSE_SELECT, toLibraryItem, type LibraryItem } from "@/modules/courses/library-origin";
import { copyProblemsToNewUnits } from "@/modules/problems/library";
import { guardConflict } from "@/modules/problems/units";
import { loadProblemStates, presetRefs } from "./problem-cells";
import { parseNewSchema } from "./templates";
import type { ColumnType, RowMode, SheetColumn, SheetMode, TemplateSchema } from "./types";

// 공유 라이브러리의 시트 템플릿(이슈 113, ADR 0014·0022 결정 T). 읽기는 교사라면 누구나(라우트가 requireTeacher()로 막는다): 템플릿은 공유 대상이고 학생 데이터가 아니다.
// 엔트리·첨부·메모·버전은 읽지도 복사하지도 않는다. 복사는 requireTeacher(courseId)를 통과한 내 강좌로만 넣는다(loadOwnCourse가 다시 확인).
// 사본은 비공개·version 1·copied_from_id로 시작하고 숨긴 열은 뺀다(템플릿 복제와 같은 규칙). 지정 문항은 내 강좌에 비공개 사본으로 함께 복사하고 지정이 그 사본을 가리키도록 다시 쓴다.

const notFound = () => new HttpError(404, "템플릿을 찾을 수 없습니다.");
const schemaOf = (row: { schemaJson: unknown }) => row.schemaJson as unknown as TemplateSchema;

/** 모든 교사의 보관하지 않은 템플릿(보관은 교사가 정리해 둔 것이라 미리보기·복사도 404다). 게시 여부와 상관없이 모두 보인다. */
export async function listLibraryTemplates(): Promise<LibraryItem[]> {
  const rows = await db.sheetTemplate.findMany({
    where: { archivedAt: null },
    select: { id: true, title: true, updatedAt: true, course: { select: LIBRARY_COURSE_SELECT } },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });
  return rows.map((row) => toLibraryItem("template", row));
}

export type LibraryTemplateColumn = { key: string; label: string; type: ColumnType; required: boolean; teacherOnly: boolean };
/** 지정된 한 칸: `row`번째 행의 `column` 열에 지정한 문항의 요약(문항이 지워졌으면 null). */
export type LibraryTemplatePreset = { row: number; key: string; column: string; summary: string | null };
export type LibraryTemplateDetail = LibraryItem & {
  mode: SheetMode;
  rowMode: RowMode;
  rowCount: number | null;
  columns: LibraryTemplateColumn[];
  presets: LibraryTemplatePreset[];
};

/** 미리보기: 숨기지 않은 열의 정의와 지정 문항의 요약. 학생 기록은 싣지 않는다. */
export async function getLibraryTemplate(templateId: string): Promise<LibraryTemplateDetail> {
  const row = await db.sheetTemplate.findFirst({
    where: { id: templateId, archivedAt: null }, // 보관한 템플릿은 목록과 같이 없는 것으로 본다
    select: { id: true, courseId: true, title: true, updatedAt: true, schemaJson: true, course: { select: LIBRARY_COURSE_SELECT } },
  });
  if (!row) throw notFound();
  const schema = schemaOf(row);
  const visible: SheetColumn[] = schema.columns.filter((c) => !c.hidden);
  const refs = presetRefs({ ...schema, columns: visible });
  const states = await loadProblemStates(db, row.courseId, [...new Set(refs.map((r) => r.problemId))]);
  return {
    ...toLibraryItem("template", row),
    mode: schema.mode,
    rowMode: schema.rowMode,
    rowCount: schema.rowCount ?? null,
    columns: visible.map((c) => ({ key: c.key, label: c.label, type: c.type, required: c.required === true, teacherOnly: c.teacherOnly === true })),
    presets: refs.map((r) => ({ row: Number(r.rowId.slice(1)), key: r.key, column: r.label, summary: states.get(r.problemId)?.summary ?? null })),
  };
}

/**
 * 템플릿을 내 강좌로 복사한다(한 트랜잭션). 읽기 전용 학년도의 강좌면 409, 원본이 없으면 404.
 * 지정 문항은 항상 새로 복사한다(같은 강좌로 복사해도): 같은 문항이 여러 행에 있으면 한 번만 복사하고 모든 행의 지정을 그 사본으로 다시 쓴다.
 * 원본 강좌의 문항이 아니거나 지워진 문항의 지정은 사본에서 뺀다(사본은 원본 강좌의 문항을 가리키지 않는다).
 */
export async function copyTemplate(teacherId: string, courseId: string, sourceId: string): Promise<{ id: string; problems: number }> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockCourse(tx, courseId); // 같은 강좌의 소단원 추가와 줄을 선다(잠금 순서 강좌 → 템플릿 → 문항)
      const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM sheet_templates WHERE id = ${sourceId}::uuid AND archived_at IS NULL FOR KEY SHARE`; // 읽는 사이 지워지지 않게
      if (locked.length !== 1) throw notFound();
      const source = await tx.sheetTemplate.findUniqueOrThrow({ where: { id: sourceId }, select: { courseId: true, title: true, schemaJson: true } });
      const schema = schemaOf(source);
      const visible: SheetColumn[] = schema.columns.filter((c) => !c.hidden);
      const copies = await copyProblemsToNewUnits(tx, courseId, source.courseId, presetRefs({ ...schema, columns: visible }).map((r) => r.problemId));
      const columns = visible.map((c): SheetColumn => {
        if (c.type !== "problem_ref" || !c.presets) return c;
        const presets = Object.fromEntries(Object.entries(c.presets).flatMap(([rowId, id]) => (copies.has(id) ? [[rowId, copies.get(id)!]] : [])));
        return { ...c, presets: Object.keys(presets).length > 0 ? presets : undefined };
      });
      const copy = parseNewSchema({ ...schema, columns });
      const row = await tx.sheetTemplate.create({
        data: { courseId, title: source.title, mode: copy.mode, schemaJson: copy as unknown as Prisma.InputJsonObject, version: 1, copiedFromId: sourceId },
        select: { id: true },
      });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "library.copy", target: row.id, meta: { kind: "template", sourceId, problems: copies.size } }, tx);
      return { id: row.id, problems: copies.size };
    }),
  );
}
