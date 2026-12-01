import type { Prisma } from "@/generated/prisma/client";
import { HttpError } from "@/lib/errors";
import type { CellChange } from "./entry-changes";
import type { EntryData, TemplateSchema } from "./types";

// image 셀 값(첨부 id 배열)과 entry_attachments 행을 맞추는 규칙(ADR 0022 2절 이슈 109). entries.ts의 쓰기 함수가 같은 트랜잭션에서 부른다.
//  - 셀에 넣는 id는 이 엔트리·이 열·이 행에 올린 내 첨부여야 한다(아니면 400 invalid_attachment).
//  - 셀에서 빠진 id와 지운 행의 첨부는 같은 트랜잭션에서 행을 지우고, 파일은 호출자가 커밋 뒤에 지운다.

type Client = Pick<Prisma.TransactionClient, "entryAttachment">;

const invalidAttachment = (message: string) => new HttpError(400, message, "invalid_attachment");

/** 이 템플릿의 image 열 key(숨긴 열 포함: 숨긴 열의 값도 data_json에 남아 첨부를 가리킨다). */
const imageKeys = (schema: TemplateSchema): Set<string> => new Set(schema.columns.filter((c) => c.type === "image").map((c) => c.key));

const idsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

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
 * 셀 변경 중 image 열에 넣는 id가 모두 이 엔트리·열·행의 내 첨부인지 본다(값의 형식은 validateCellValue가 이미 봤다).
 * entryId가 null(첫 저장, 엔트리와 첨부가 아직 없음)이면 비어 있지 않은 image 값은 모두 400이다.
 */
export async function assertCellAttachments(client: Client, studentId: string, entryId: string | null, schema: TemplateSchema, cells: CellChange[]): Promise<void> {
  const keys = imageKeys(schema);
  const wanted = cells.filter((c) => keys.has(c.key)).flatMap((c) => idsOf(c.value).map((id) => ({ id, key: c.key, rowId: c.rowId })));
  if (wanted.length === 0) return;
  const message = "사진이 이 칸에 올린 것이 아닙니다. 다시 올려 주세요.";
  if (entryId === null) throw invalidAttachment(message);
  const found = await client.entryAttachment.findMany({
    where: { entryId, studentId, id: { in: [...new Set(wanted.map((w) => w.id))] } },
    select: { id: true, columnKey: true, rowId: true },
  });
  const byId = new Map(found.map((a) => [a.id, a]));
  for (const { id, key, rowId } of wanted) {
    const attachment = byId.get(id);
    if (!attachment || attachment.columnKey !== key || attachment.rowId !== rowId) throw invalidAttachment(message);
  }
}

/**
 * 쓰기 결과(next)가 더 이상 가리키지 않는 첨부(셀에서 뺌·행 삭제)와 지운 행의 첨부 전부(셀에 못 붙은 것 포함)의 행을 지우고 파일 키를 돌려준다.
 * 파일은 이 트랜잭션이 커밋된 뒤에 지운다(ADR 0018 해제 절차).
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
  const rows = await client.entryAttachment.findMany({
    where: { entryId, studentId, OR: [{ id: { in: gone } }, { rowId: { in: removedRows } }] },
    select: { id: true, storageKey: true },
  });
  if (rows.length === 0) return [];
  await client.entryAttachment.deleteMany({ where: { id: { in: rows.map((r) => r.id) }, entryId, studentId } });
  return rows.map((r) => r.storageKey);
}
