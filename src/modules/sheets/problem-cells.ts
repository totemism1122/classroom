import type { Prisma } from "@/generated/prisma/client";
import type { ProblemDifficulty } from "@/generated/prisma/enums";
import { DIFFICULTY_LABEL } from "@/lib/difficulty";
import { HttpError } from "@/lib/errors";
import { excerptOf } from "@/modules/problems/excerpt";
import type { CellChange } from "./entry-changes";
import { studentColumns } from "./cells";
import type { EntryData, ProblemRefValue, TemplateSchema } from "./types";

// problem_ref 셀(이슈 110, ADR 0022 2절 "problem_ref 셀"). entries.ts의 쓰기·읽기 함수가 부른다.
//  - 쓰기: 셀 값 `{id}`는 이 강좌의 공개 문항이어야 하고(아니면 400 invalid_problem_ref, 본문의 invalid에 문제 문항 id 목록), 저장하는 값의 summary는 서버가 문항에서 채운다.
//  - 읽기: 저장된 `{id, summary}`를 현재 문항 상태(open·hidden·deleted)를 곁들인 응답 값으로 풀어 준다. 비공개·삭제 문항은 summary를 싣지 않는다. data_json은 건드리지 않는다.

type Client = Pick<Prisma.TransactionClient, "problem">;

/** 소단원 부분과 본문 부분 각각의 상한(글자). 한 줄 요약이 칸에서 잘리더라도 DB에는 이 길이로 둔다. */
const SUMMARY_UNIT_CHARS = 40;
const SUMMARY_BODY_CHARS = 40;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const refKeys = (schema: TemplateSchema): Set<string> => new Set(schema.columns.filter((c) => c.type === "problem_ref").map((c) => c.key));

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

/** 칸에 보일 평문 한 줄: `<소단원 section> <소단원 title> · <하|중|상> · <본문 앞부분>`. 마크다운·HTML이 아니다. */
export function problemSummary(problem: { difficulty: ProblemDifficulty; bodyMd: string; unit: { section: string; title: string } }): string {
  const unit = clip(`${problem.unit.section} ${problem.unit.title}`.trim(), SUMMARY_UNIT_CHARS);
  return [unit, DIFFICULTY_LABEL[problem.difficulty], excerptOf(problem.bodyMd, SUMMARY_BODY_CHARS)].filter((part) => part !== "").join(" · ");
}

const refId = (value: unknown): string | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" && UUID.test(id) ? id.toLowerCase() : null;
};

/**
 * 셀 변경 중 problem_ref 열의 `{id}`가 모두 이 강좌의 공개 문항인지 보고, summary를 채운 변경을 돌려준다(값의 형식은 validateCellValue가 이미 봤다).
 * 문제가 있으면 문제 id를 모두 모아 400 invalid_problem_ref의 `invalid`에 싣는다(화면이 그 셀만 떼어 내고 나머지를 보낸다). 지움(null)은 통과한다.
 */
export async function fillProblemRefs(client: Client, courseId: string, schema: TemplateSchema, cells: CellChange[]): Promise<CellChange[]> {
  const keys = refKeys(schema);
  const wanted = cells.filter((c) => keys.has(c.key)).map((c) => refId(c.value)).filter((id): id is string => id !== null);
  if (wanted.length === 0) return cells;
  const found = await client.problem.findMany({
    where: { id: { in: [...new Set(wanted)] }, published: true, unit: { courseId } },
    select: { id: true, difficulty: true, bodyMd: true, unit: { select: { section: true, title: true } } },
  });
  const byId = new Map(found.map((p) => [p.id, p]));
  const invalid = [...new Set(wanted.filter((id) => !byId.has(id)))];
  if (invalid.length > 0) throw new HttpError(400, "비공개이거나 지워진 문항, 또는 이 강좌의 문항이 아니라 고를 수 없습니다.", "invalid_problem_ref", undefined, { invalid });
  return cells.map((cell): CellChange => {
    const id = keys.has(cell.key) ? refId(cell.value) : null;
    if (id === null) return cell;
    const value: ProblemRefValue = { id, summary: problemSummary(byId.get(id)!) };
    return { ...cell, value };
  });
}

export type ProblemRefState = "open" | "hidden" | "deleted";
/** 학생 응답의 problem_ref 셀 값. open일 때만 summary·unitId·difficulty가 있다(unitId·difficulty는 화면이 기존 학생 문항 API로 문항을 찾는 데 쓴다). */
export type ProblemRefView = { id: string; state: ProblemRefState; summary?: string; unitId?: string; difficulty?: ProblemDifficulty };

type Placement = { published: boolean; unitId: string; difficulty: ProblemDifficulty; /** 지금 문항으로 만든 요약(저장된 summary는 본문이 고쳐지면 낡는다) */ summary: string };
export type ProblemStates = Map<string, Placement>;

/** 학생에게 보이는 problem_ref 열 중 지정 문항(사용자 결정 T)이 있는 열. */
const presetColumns = (schema: TemplateSchema) =>
  studentColumns(schema).flatMap((c) => (c.type === "problem_ref" && c.presets && Object.keys(c.presets).length > 0 ? [{ key: c.key, presets: c.presets }] : []));

export type PresetRef = { /** schema.columns 안의 위치 */ index: number; key: string; label: string; rowId: string; problemId: string };

/** 문서의 모든 지정 문항(숨긴 열 포함, 열·행 순서). 저장·복사가 쓴다. */
export function presetRefs(schema: TemplateSchema): PresetRef[] {
  return schema.columns.flatMap((c, index) =>
    c.type === "problem_ref" && c.presets
      ? Object.entries(c.presets).sort(([a], [b]) => Number(a.slice(1)) - Number(b.slice(1))).map(([rowId, problemId]) => ({ index, key: c.key, label: c.label, rowId, problemId }))
      : [],
  );
}

/**
 * data_json 위에 교사가 지정한 문항 `{id}`를 얹은 데이터(고정 행만). 지정은 data_json에 저장하지 않고 읽을 때 덧씌운다(사용자 결정 T).
 * 지정 칸은 저장된 값이 있어도 지정이 이기고, 값이 쓰인 적 없는 행도 나타난다. 이 결과를 풀이 함수(presentProblemCells 등)에 넘긴다.
 */
export function applyPresets(schema: TemplateSchema, data: EntryData): EntryData {
  const columns = presetColumns(schema);
  if (columns.length === 0) return data;
  const rows = new Map((data.rows ?? []).map((r) => [r.id, { id: r.id, cells: { ...r.cells } }]));
  for (const { key, presets } of columns) {
    for (const [rowId, id] of Object.entries(presets)) {
      const row = rows.get(rowId) ?? { id: rowId, cells: {} };
      row.cells[key] = { id };
      rows.set(rowId, row);
    }
  }
  return { ...data, rows: [...rows.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))) };
}

/** data_json 행들의 problem_ref 열이 가리키는 문항 id와 지정 문항 id(중복 없음). */
export function problemRefIds(schema: TemplateSchema, datas: EntryData[]): string[] {
  const keys = refKeys(schema);
  if (keys.size === 0) return [];
  const ids = new Set<string>(presetColumns(schema).flatMap((c) => Object.values(c.presets)));
  for (const data of datas) {
    for (const row of data.rows ?? []) for (const [key, value] of Object.entries(row.cells)) if (keys.has(key)) {
      const id = refId(value);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

/** 이 강좌에 있는 문항의 현재 상태. 없는 id(지워졌거나 남의 강좌 id)는 맵에 없다. */
export async function loadProblemStates(client: Client, courseId: string, ids: string[]): Promise<ProblemStates> {
  if (ids.length === 0) return new Map();
  const rows = await client.problem.findMany({ where: { id: { in: ids }, unit: { courseId } }, select: { id: true, published: true, unitId: true, difficulty: true, bodyMd: true, unit: { select: { section: true, title: true } } } });
  return new Map(rows.map((r) => [r.id, { published: r.published, unitId: r.unitId, difficulty: r.difficulty, summary: problemSummary(r) }]));
}

/** 저장된 problem_ref 값 한 개를 학생 응답 값으로. 형식이 깨진 값은 null(셀을 비운 것으로 본다). */
export function presentProblemRef(value: unknown, states: ProblemStates): ProblemRefView | null {
  const id = refId(value);
  if (id === null) return null;
  const placement = states.get(id);
  if (!placement) return { id, state: "deleted" };
  if (!placement.published) return { id, state: "hidden" };
  return { id, state: "open", summary: placement.summary, unitId: placement.unitId, difficulty: placement.difficulty };
}

/** 학생에게 보일 셀 값들 중 problem_ref 열의 값만 풀어 쓴다. */
export function presentProblemCells(schema: TemplateSchema, cells: Record<string, unknown>, states: ProblemStates): Record<string, unknown> {
  const keys = refKeys(schema);
  if (keys.size === 0) return cells;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cells)) {
    if (!keys.has(key)) out[key] = value;
    else {
      const view = presentProblemRef(value, states);
      if (view) out[key] = view;
    }
  }
  return out;
}

/** 교사 응답의 problem_ref 셀 값(이슈 111). 학생과 달리 비공개 문항의 요약도 싣는다(자기 강좌의 문항). 삭제된 문항은 저장된 요약을 싣는다. */
export type TeacherProblemRefView = { id: string; state: ProblemRefState; summary?: string };

/** 교사에게 보일 셀 값들 중 problem_ref 열의 값만 풀어 쓴다(open·hidden은 지금 문항의 요약, deleted는 저장된 요약). */
export function presentTeacherProblemCells(schema: TemplateSchema, cells: Record<string, unknown>, states: ProblemStates): Record<string, unknown> {
  const keys = refKeys(schema);
  if (keys.size === 0) return cells;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cells)) {
    if (!keys.has(key)) {
      out[key] = value;
      continue;
    }
    const id = refId(value);
    if (id === null) continue;
    const placement = states.get(id);
    const stored = (value as { summary?: unknown }).summary;
    const summary = placement?.summary ?? (typeof stored === "string" ? stored : undefined);
    const view: TeacherProblemRefView = { id, state: !placement ? "deleted" : placement.published ? "open" : "hidden", ...(summary !== undefined ? { summary } : {}) };
    out[key] = view;
  }
  return out;
}
