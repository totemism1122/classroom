import { invalid, onlyKeys } from "@/modules/courses/input";
import { parseEntryChanges, type CellChange } from "./entry-changes";
import { UNSAFE_CHAR_MESSAGE, hasUnsafeChar } from "./text";

// 교사 엔트리 쓰기·메모 요청 본문의 모양 검사(이슈 111, ADR 0022). DB·HTTP 없음, 오류는 HttpError(400).
// 열·행·값의 의미 검사(teacherOnly 열인지, 행이 있는지, 값 형식)는 서비스가 엔트리를 읽은 뒤에 한다.

type Raw = Record<string, unknown>;

export const SCORE_MAX = 99999.99;
export const NOTE_MAX_LENGTH = 2000;

export type TeacherChanges = { cells: CellChange[]; /** undefined: 바꾸지 않음, null: 지움 */ score: number | null | undefined };

function parseScore(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > SCORE_MAX) throw invalid(`점수는 0 이상 ${SCORE_MAX} 이하의 숫자여야 합니다.`);
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-6) throw invalid("점수는 소수 둘째 자리까지 쓸 수 있습니다.");
  return Math.round(value * 100) / 100;
}

/** PATCH 본문: `{ cells?: [{rowId, key, value}], score?: number | null }`. 행 연산(rows)은 교사에게 없다. */
export function parseTeacherChanges(body: Raw): TeacherChanges {
  onlyKeys(body, ["cells", "score"]);
  const { score, ...rest } = body;
  const changes = parseEntryChanges(rest);
  const parsed = parseScore(score);
  if (changes.cells.length === 0 && parsed === undefined) throw invalid("바꿀 항목이 없습니다.");
  return { cells: changes.cells, score: parsed };
}

function noteBody(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > NOTE_MAX_LENGTH) throw invalid(`메모는 1~${NOTE_MAX_LENGTH}자여야 합니다.`);
  if (hasUnsafeChar(value)) throw invalid(UNSAFE_CHAR_MESSAGE);
  return value;
}

/** POST 본문: `{ rowId, key, body }` */
export function parseNoteCreate(body: Raw): { rowId: string; key: string; body: string } {
  onlyKeys(body, ["rowId", "key", "body"]);
  if (typeof body.rowId !== "string" || typeof body.key !== "string") throw invalid("rowId와 key(문자열)가 필요합니다.");
  return { rowId: body.rowId, key: body.key, body: noteBody(body.body) };
}

/** PATCH 본문: `{ body }` */
export function parseNotePatch(body: Raw): { body: string } {
  onlyKeys(body, ["body"]);
  return { body: noteBody(body.body) };
}
