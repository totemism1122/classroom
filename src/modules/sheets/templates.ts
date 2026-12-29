import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { clearExtensions } from "@/modules/access/deadlines";
import { record } from "@/modules/audit";
import { assertWritable, loadOwnCourse } from "@/modules/courses/scope";
import { isObservationSheet } from "./cells";
import { canonical } from "./canonical";
import { loadProblemStates, presetRefs } from "./problem-cells";
import { mergeTemplateSchema, parseTemplateSchema } from "./schema";
import type { SchemaIssue, SheetColumn, SheetMode, TemplateSchema } from "./types";
import { now } from "@/lib/time";

// 시트 템플릿 서비스(이슈 106, ADR 0022 1·5절). 교사 쪽 함수는 모두 teacherId·courseId로 강좌 소유를 다시 확인하고(loadOwnCourse, 절대 규칙 2),
// 템플릿 조회에는 강좌 조건(`courseId`)을 건다. 남의 강좌의 템플릿 id를 내 강좌 경로에 넣어도 404다(존재 여부를 알리지 않는다, materials와 같다).
// 엔트리(학생 데이터)를 세는 조회는 항상 `template: { courseId, course: { teacherId } }`를 건다(절대 규칙 2).
// 수정·삭제는 템플릿 행을 FOR UPDATE로 잠근 같은 트랜잭션에서 엔트리 존재를 확인한다. 이것이 결정 E·F·삭제 정책을 지키려면 엔트리를 만드는 쪽(학생의 첫 저장, 교사의 엔트리 생성)도
// 트랜잭션 첫머리에 템플릿 행을 FOR KEY SHARE로 잠근 뒤에 schema·published·archived를 읽고 INSERT해야 한다(잠금 순서 템플릿 → 엔트리, ADR 0022 3절). INSERT의 암묵 잠금만으로는 먼저 읽은 낡은 schema로 검증할 수 있다.
// audit meta에는 id·필드 이름·버전만 싣는다(제목·열 이름은 싣지 않는다).

const notFound = () => new HttpError(404, "템플릿을 찾을 수 없습니다.");
export const invalidSchema = (issues: SchemaIssue[]) =>
  new HttpError(400, issues.length > 1 ? `${issues[0].message} (외 ${issues.length - 1}건)` : issues[0].message, "invalid_schema", undefined, { issues });
export const templateStale = (current: TemplateDetail) =>
  new HttpError(409, "다른 곳에서 바뀌었습니다. 새로 고친 뒤 다시 저장하세요.", "template_stale", undefined, { current });
const hasEntriesError = () =>
  new HttpError(409, "학생 기록이 있는 템플릿은 지울 수 없습니다. 보관하면 학생 화면에서만 숨기고 기록은 그대로 둡니다.", "has_entries");

export type TemplateSummary = {
  id: string;
  title: string;
  mode: TemplateSchema["mode"];
  version: number;
  published: boolean;
  archivedAt: string | null;
  /** 수행평가 과제별 마감(ADR 0027). 없으면 null */
  dueAt: string | null;
  copiedFromId: string | null;
  /** 교사 전용 열만 있는 관찰기록 표(결정 H): 학생에게 보이지 않는다. */
  observation: boolean;
  columnCount: number;
  /** 학생 기록(엔트리) 수. 0이면 지울 수 있고 1 이상이면 보관만 된다. */
  entryCount: number;
  createdAt: string;
  updatedAt: string;
};
export type TemplateDetail = TemplateSummary & { schema: TemplateSchema };

const SUMMARY_SELECT = {
  id: true,
  title: true,
  mode: true,
  version: true,
  published: true,
  archivedAt: true,
  dueAt: true,
  copiedFromId: true,
  schemaJson: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { entries: true } },
} satisfies Prisma.SheetTemplateSelect;
type Row = Prisma.SheetTemplateGetPayload<{ select: typeof SUMMARY_SELECT }>;

// schema_json은 이 서비스만 쓰고 parseTemplateSchema를 통과한 값이다(DB CHECK가 mode·version 일치를 지킨다).
const schemaOf = (row: { schemaJson: unknown }) => row.schemaJson as unknown as TemplateSchema;

function toSummary(row: Row): TemplateSummary {
  const schema = schemaOf(row);
  return {
    id: row.id,
    title: row.title,
    mode: row.mode,
    version: row.version,
    published: row.published,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    dueAt: row.dueAt?.toISOString() ?? null,
    copiedFromId: row.copiedFromId,
    observation: isObservationSheet(schema),
    columnCount: schema.columns.filter((c) => !c.hidden).length,
    entryCount: row._count.entries,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
const toDetail = (row: Row): TemplateDetail => ({ ...toSummary(row), schema: schemaOf(row) });

// ---- 교사 ----

export type ArchivedFilter = "exclude" | "include" | "only";

/** 내 강좌의 템플릿. 보관함은 기본으로 빼고(`include`는 함께, `only`는 보관한 것만) 게시 여부와 상관없이 모두 준다. */
export async function listTemplates(teacherId: string, courseId: string, archived: ArchivedFilter = "exclude"): Promise<TemplateSummary[]> {
  await loadOwnCourse(teacherId, courseId);
  const archivedWhere = archived === "exclude" ? { archivedAt: null } : archived === "only" ? { archivedAt: { not: null } } : {};
  const rows = await db.sheetTemplate.findMany({
    where: { courseId, ...archivedWhere },
    select: SUMMARY_SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  return rows.map(toSummary);
}

export async function getTemplate(teacherId: string, courseId: string, templateId: string): Promise<TemplateDetail> {
  await loadOwnCourse(teacherId, courseId);
  const row = await db.sheetTemplate.findFirst({ where: { id: templateId, courseId }, select: SUMMARY_SELECT });
  if (!row) throw notFound();
  return toDetail(row);
}

/** 새 템플릿의 문서. 클라이언트가 보낸 version은 믿지 않고 1로 강제한다(ADR 0022 1절). */
export function parseNewSchema(raw: unknown): TemplateSchema {
  const candidate = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>), version: 1 } : raw;
  const parsed = parseTemplateSchema(candidate);
  if (!parsed.ok) throw invalidSchema(parsed.issues);
  return parsed.value;
}

/**
 * 새로 지정한 문항(이전 문서에 없던 id)이 이 강좌의 문항인지 본다(사용자 결정 T). 비공개 문항도 허용한다: 미리 지정해 두고 나중에 공개하는 흐름이다.
 * 이전에 지정했던 문항은 다시 보지 않는다(그 뒤 지워졌어도 다른 수정을 막지 않는다).
 */
async function assertPresetProblems(tx: Pick<Prisma.TransactionClient, "problem">, courseId: string, schema: TemplateSchema, previous?: TemplateSchema): Promise<void> {
  const known = new Set((previous ? presetRefs(previous) : []).map((p) => p.problemId));
  const wanted = presetRefs(schema).filter((p) => !known.has(p.problemId));
  if (wanted.length === 0) return;
  const found = await tx.problem.findMany({ where: { id: { in: [...new Set(wanted.map((p) => p.problemId))] }, unit: { courseId } }, select: { id: true } });
  const own = new Set(found.map((p) => p.id));
  const issues = wanted
    .filter((p) => !own.has(p.problemId))
    .map((p): SchemaIssue => ({ path: `columns[${p.index}].presets.${p.rowId}`, code: "preset_problem", message: `열 "${p.label}"(${p.key}): ${p.rowId.slice(1)}번째 행에 지정한 문항이 이 강좌의 문항이 아닙니다.` }));
  if (issues.length > 0) throw invalidSchema(issues);
}

export async function createTemplate(teacherId: string, courseId: string, input: { title: string; schema: TemplateSchema }): Promise<TemplateDetail> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return db.$transaction(async (tx) => {
    await assertPresetProblems(tx, courseId, input.schema);
    const row = await tx.sheetTemplate.create({
      data: { courseId, title: input.title, mode: input.schema.mode, schemaJson: input.schema as unknown as Prisma.InputJsonObject, version: 1 },
      select: SUMMARY_SELECT,
    });
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "template.create", target: row.id, meta: { mode: row.mode } }, tx);
    return toDetail(row);
  });
}

export type TemplatePatch = { title?: string; /** 검증 전의 원본 문서 */ schema?: unknown; published?: boolean; archived?: boolean; /** null이면 마감과 연장을 지운다 */ dueAt?: Date | null };

/** 숨긴 열의 위치 차이로 내용이 같은데 버전이 오르지 않게, 숨긴 열은 key 순으로 뒤에 모아 비교한다. */
function withoutOrderOfHidden(schema: TemplateSchema): TemplateSchema {
  const visible = schema.columns.filter((c) => !c.hidden);
  const hidden = schema.columns.filter((c) => c.hidden).sort((a, b) => (a.key < b.key ? -1 : 1));
  return { ...schema, columns: [...visible, ...hidden] };
}

/** 템플릿 행을 잠근다(수정·삭제·학생의 첫 저장을 직렬화한다). 이 강좌의 템플릿이 아니면 false. */
async function lockTemplate(tx: Prisma.TransactionClient, courseId: string, templateId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM sheet_templates WHERE id = ${templateId}::uuid AND course_id = ${courseId}::uuid FOR UPDATE`;
  return rows.length === 1;
}

/** 학생 기록(엔트리)이 하나라도 있는가. 소유자 조건을 건다(절대 규칙 2). */
async function hasEntries(tx: Prisma.TransactionClient, teacherId: string, courseId: string, templateId: string): Promise<boolean> {
  const entry = await tx.sheetEntry.findFirst({ where: { templateId, template: { courseId, course: { teacherId } } }, select: { id: true } });
  return entry !== null;
}

/**
 * 제목·문서·게시·보관을 고친다. 문서가 오면 mergeTemplateSchema로 병합한다(version = 이전 + 1, 결정 E·F·H는 엔트리 유무로 판정).
 * 문서의 내용이 그대로면 version을 올리지 않는다. 제목·게시·보관은 version과 무관하다(결정 K).
 */
export async function updateTemplate(teacherId: string, courseId: string, templateId: string, patch: TemplatePatch): Promise<TemplateDetail> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return db.$transaction(async (tx) => {
    if (!(await lockTemplate(tx, courseId, templateId))) throw notFound();
    const current = await tx.sheetTemplate.findFirstOrThrow({ where: { id: templateId, courseId }, select: SUMMARY_SELECT });
    const data: Prisma.SheetTemplateUpdateInput = {};
    const fields: string[] = [];

    if (patch.title !== undefined && patch.title !== current.title) {
      data.title = patch.title;
      fields.push("title");
    }
    if (patch.published !== undefined && patch.published !== current.published) {
      data.published = patch.published;
      fields.push("published");
    }
    if (patch.archived !== undefined && patch.archived !== (current.archivedAt !== null)) {
      data.archivedAt = patch.archived ? now() : null;
      fields.push("archived");
    }
    if (patch.schema !== undefined) {
      const previous = schemaOf(current);
      // 보낸 version은 편집기가 열었을 때의 저장 버전(기대 버전)이다. 다르면 오래된 화면이라 덮어쓰지 않는다(다른 탭의 저장 덮어쓰기·숨긴 열 key 오인 방지).
      const sent = typeof patch.schema === "object" && patch.schema !== null && !Array.isArray(patch.schema) ? (patch.schema as Record<string, unknown>).version : undefined;
      if (typeof sent === "number" && Number.isInteger(sent) && sent !== previous.version) throw templateStale(toDetail(current));
      const parsed = parseTemplateSchema(patch.schema);
      if (!parsed.ok) throw invalidSchema(parsed.issues);
      const merged = mergeTemplateSchema(previous, parsed.value, { hasEntries: await hasEntries(tx, teacherId, courseId, templateId) });
      if (!merged.ok) throw invalidSchema(merged.issues);
      const next = merged.value.schema;
      await assertPresetProblems(tx, courseId, next, previous);
      if (canonical(withoutOrderOfHidden({ ...next, version: previous.version })) !== canonical(withoutOrderOfHidden(previous))) {
        data.schemaJson = next as unknown as Prisma.InputJsonObject;
        data.mode = next.mode;
        data.version = next.version;
        fields.push("schema");
      }
    }

    const dueAt = patch.dueAt === undefined ? current.dueAt : patch.dueAt;
    const nextSchema = data.schemaJson ? (data.schemaJson as unknown as TemplateSchema) : schemaOf(current);
    if (dueAt !== null && (nextSchema.mode !== "assessment" || isObservationSheet(nextSchema))) {
      throw new HttpError(400, "마감은 학생이 쓰는 수행평가에만 둘 수 있습니다. 마감을 먼저 지우세요.", "deadline_not_allowed");
    }
    const dueChanged = dueAt?.getTime() !== current.dueAt?.getTime();
    if (dueChanged) {
      data.dueAt = dueAt;
      fields.push("due_at");
      if (dueAt === null) await clearExtensions(tx, teacherId, courseId, templateId);
    }

    if (fields.length === 0) return toDetail(current); // 바뀐 것이 없으면 쓰지도 기록하지도 않는다
    const row = await tx.sheetTemplate.update({ where: { id: templateId }, data, select: SUMMARY_SELECT });
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "template.update", target: templateId, meta: { fields, version: row.version, ...(dueChanged ? { dueAt: row.dueAt?.toISOString() ?? null } : {}) } }, tx);
    return toDetail(row);
  });
}

/** 엔트리가 없는 템플릿만 지운다. 있으면 409 has_entries(교사에게는 보관을 권한다). */
export async function deleteTemplate(teacherId: string, courseId: string, templateId: string): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  try {
    await db.$transaction(async (tx) => {
      if (!(await lockTemplate(tx, courseId, templateId))) throw notFound();
      if (await hasEntries(tx, teacherId, courseId, templateId)) throw hasEntriesError();
      await tx.sheetTemplate.delete({ where: { id: templateId } });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "template.delete", target: templateId }, tx);
    });
  } catch (error) {
    // 엔트리 INSERT가 잠금 사이를 비집고 들어왔더라도 FK(RESTRICT)가 막는다(ADR 0022 1절).
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") throw hasEntriesError();
    throw error;
  }
}

/** 편집기가 지정 문항을 보이는 데 쓰는 정보: 문항 id → 요약·공개 여부(이 강좌에 없는 문항은 null). */
export async function presetSummaries(courseId: string, schema: TemplateSchema): Promise<Record<string, { summary: string; published: boolean } | null>> {
  const ids = [...new Set(presetRefs(schema).map((p) => p.problemId))];
  const states = await loadProblemStates(db, courseId, ids);
  return Object.fromEntries(ids.map((id) => [id, states.has(id) ? { summary: states.get(id)!.summary, published: states.get(id)!.published } : null]));
}

const COPY_SUFFIX = " (복사)";
export const TITLE_MAX_LENGTH = 100;

/**
 * 같은 강좌에 사본을 만든다: 비공개·version 1·copied_from_id 기록. 숨긴 열은 뺀다(사본에는 엔트리가 없어 보존할 데이터가 없다).
 * 엔트리가 있는 템플릿도 복제할 수 있다(결정 E·F가 막은 변경의 우회 경로다). 엔트리·첨부는 복사하지 않는다.
 */
export async function duplicateTemplate(teacherId: string, courseId: string, templateId: string): Promise<TemplateDetail> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  try {
    return await db.$transaction(async (tx) => {
      // 원본을 FOR KEY SHARE로 잠그고 읽는다(그사이 삭제되지 않게, 수정 중인 값은 커밋을 기다렸다 본다).
      const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM sheet_templates WHERE id = ${templateId}::uuid AND course_id = ${courseId}::uuid FOR KEY SHARE`;
      if (locked.length !== 1) throw notFound();
      const source = await tx.sheetTemplate.findFirstOrThrow({ where: { id: templateId, courseId }, select: SUMMARY_SELECT });
      const schema = schemaOf(source);
      const visible: SheetColumn[] = schema.columns.filter((c) => !c.hidden);
      const copy = parseNewSchema({ ...schema, columns: visible });
      const title = `${[...source.title].slice(0, TITLE_MAX_LENGTH - [...COPY_SUFFIX].length).join("")}${COPY_SUFFIX}`;
      const row = await tx.sheetTemplate.create({
        data: { courseId, title, mode: copy.mode, schemaJson: copy as unknown as Prisma.InputJsonObject, version: 1, copiedFromId: source.id },
        select: SUMMARY_SELECT,
      });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "template.duplicate", target: row.id, meta: { sourceId: source.id } }, tx);
      return toDetail(row);
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") throw notFound(); // 잠금 사이에 원본이 지워졌다
    throw error;
  }
}

// ---- 학생 ----

export type StudentTemplate = {
  id: string;
  title: string;
  mode: TemplateSchema["mode"];
  version: number;
  rowMode: TemplateSchema["rowMode"];
  rowCount: number | null;
  /** 숨기지 않은 학생 열. teacherOnly 열은 정의도 주지 않는다(결정 L). */
  columns: SheetColumn[];
  /** 제출 확인창의 교사 문구(ADR 0036). 없으면 항목이 없다. */
  submitMessage?: string;
};

/** 학생에게 주는 템플릿 모양: hidden·teacherOnly 열 정의를 빼고 export 설정·사본 출처·게시 상태는 주지 않는다(결정 L). 관찰기록 표는 호출자가 먼저 거른다. */
export function toStudentTemplate(row: { id: string; title: string; schemaJson: unknown }): StudentTemplate {
  const schema = schemaOf(row);
  return {
    id: row.id,
    title: row.title,
    mode: schema.mode,
    version: schema.version,
    rowMode: schema.rowMode,
    rowCount: schema.rowCount ?? null,
    columns: schema.columns.filter((c) => !c.hidden && !c.teacherOnly),
    ...(schema.submitMessage ? { submitMessage: schema.submitMessage } : {}),
  };
}

/**
 * 학생 목록: 내 강좌의 게시·미보관·관찰기록 표가 아닌 템플릿(결정 H·K). 템플릿은 공유 라이브러리 데이터라 student_id가 아니라 강좌·공개 조건을 건다.
 * `closedTabs`(closedSheetTabs의 결과)에 든 mode의 템플릿은 읽지도 않는다(ADR 0024 2절). 일부러 필수 인자라 호출부가 시간대 판정을 빼먹을 수 없다.
 */
export async function listStudentTemplates(courseId: string, closedTabs: readonly SheetMode[]): Promise<StudentTemplate[]> {
  const rows = await db.sheetTemplate.findMany({
    where: { courseId, published: true, archivedAt: null, mode: { notIn: [...closedTabs] } },
    select: { id: true, title: true, schemaJson: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.filter((row) => !isObservationSheet(schemaOf(row))).map(toStudentTemplate);
}
