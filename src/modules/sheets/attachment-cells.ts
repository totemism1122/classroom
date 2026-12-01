import type { Prisma } from "@/generated/prisma/client";
import { HttpError } from "@/lib/errors";
import type { CellChange } from "./entry-changes";
import type { EntryData, TemplateSchema } from "./types";

// image 셀 값(첨부 id 배열)과 entry_attachments 행을 맞추는 규칙(ADR 0022 2절 이슈 109). entries.ts의 쓰기 함수가 같은 트랜잭션에서 부른다.
//  - 셀에 넣는 id는 이 엔트리·이 열·이 행에 올린 내 첨부여야 한다(아니면 400 invalid_attachment, 본문의 invalid에 문제 id 목록).
//  - 셀에서 빠진 id와 지운 행의 첨부는 같은 트랜잭션에서 행을 지우고, 파일은 호출자가 커밋 뒤에 지운다. 제출본(submit 스냅숏)이 가리키는 첨부는 지우지 않는다(사용자 결정 Q).

type Client = Pick<Prisma.TransactionClient, "entryAttachment" | "sheetEntryVersion">;

/** 이 템플릿의 image 열 key(숨긴 열 포함: 숨긴 열의 값도 data_json에 남아 첨부를 가리킨다). */
const imageKeys = (schema: TemplateSchema): Set<string> => new Set(schema.columns.filter((c) => c.type === "image").map((c) => c.key));

export const idsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** data_json의 image 셀이 가리키는 첨부 id 전부. */
export function referencedAttachmentIds(schema: TemplateSchema, data: EntryData): Set<string> {
  const keys = imageKeys(schema);
  const ids = new Set<string>();
  for (const row of data.rows ?? []) {
    for (const [key, value] of Object.entries(row.cells)) if (keys.has(key)) for (const id of idsOf(value)) ids.add(id);
  }
  return ids;
}

/**
 * 제출본이 가리키는 첨부 id(`reason = submit` 스냅숏의 모든 셀 배열 속 문자열). 열 정의가 그 뒤에 바뀌었어도 놓치지 않게 열 key를 보지 않는다.
 * 스냅숏은 엔트리당 제출·재작성 횟수만큼이라 적다.
 */
export async function preservedAttachmentIds(client: Pick<Client, "sheetEntryVersion">, studentId: string, entryId: string): Promise<Set<string>> {
  const versions = await client.sheetEntryVersion.findMany({ where: { entryId, studentId, reason: "submit" }, select: { dataJson: true } });
  const ids = new Set<string>();
  for (const { dataJson } of versions) {
    for (const row of (dataJson as EntryData).rows ?? []) for (const value of Object.values(row.cells)) for (const id of idsOf(value)) ids.add(id);
  }
  return ids;
}

/**
 * 셀 변경 중 image 열에 넣는 id가 모두 이 엔트리·열·행의 내 첨부인지 본다(값의 형식은 validateCellValue가 이미 봤다).
 * entryId가 null이면 비어 있지 않은 image 값은 모두 400이다. 문제가 있으면 문제 id를 모두 모아 400 invalid_attachment의 `invalid`에 싣는다(화면이 그 id만 떼어 내고 나머지를 보낸다).
 */
export async function assertCellAttachments(client: Pick<Client, "entryAttachment">, studentId: string, entryId: string | null, schema: TemplateSchema, cells: CellChange[]): Promise<void> {
  const keys = imageKeys(schema);
  const wanted = cells.filter((c) => keys.has(c.key)).flatMap((c) => idsOf(c.value).map((id) => ({ id, key: c.key, rowId: c.rowId })));
  if (wanted.length === 0) return;
  const found =
    entryId === null
      ? []
      : await client.entryAttachment.findMany({ where: { entryId, studentId, id: { in: [...new Set(wanted.map((w) => w.id))] } }, select: { id: true, columnKey: true, rowId: true } });
  const byId = new Map(found.map((a) => [a.id, a]));
  const invalid = [...new Set(wanted.filter(({ id, key, rowId }) => {
    const attachment = byId.get(id);
    return !attachment || attachment.columnKey !== key || attachment.rowId !== rowId;
  }).map((w) => w.id))];
  if (invalid.length > 0) throw new HttpError(400, "사진이 이 칸에 올린 것이 아닙니다. 다시 올려 주세요.", "invalid_attachment", undefined, { invalid });
}

/**
 * 쓰기 결과(next)가 더 이상 가리키지 않는 첨부(셀에서 뺌·행 삭제)와 지운 행의 첨부 전부(셀에 못 붙은 것 포함)의 행을 지우고 파일 키를 돌려준다.
 * 제출본이 가리키는 첨부는 지우지 않는다. 파일은 이 트랜잭션이 커밋된 뒤에 지운다(ADR 0018 해제 절차).
 */
export async function deleteDroppedAttachments(
  client: Client,
  studentId: string,
  entryId: string,
  schema: TemplateSchema,
  before: EntryData,
  next: EntryData,
  removedRows: string[],
): Promise<string[]> {
  const kept = referencedAttachmentIds(schema, next);
  const gone = [...referencedAttachmentIds(schema, before)].filter((id) => !kept.has(id));
  if (gone.length === 0 && removedRows.length === 0) return [];
  const preserved = await preservedAttachmentIds(client, studentId, entryId);
  const rows = await client.entryAttachment.findMany({
    where: { entryId, studentId, OR: [{ id: { in: gone } }, { rowId: { in: removedRows } }] },
    select: { id: true, storageKey: true },
  });
  const doomed = rows.filter((r) => !preserved.has(r.id));
  if (doomed.length === 0) return [];
  await client.entryAttachment.deleteMany({ where: { id: { in: doomed.map((r) => r.id) }, entryId, studentId } });
  return doomed.map((r) => r.storageKey);
}
