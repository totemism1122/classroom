import { bodyId, invalid, onlyKeys, optionalBoolField, optionalTextField, textField } from "@/modules/courses/input";
import { normalizeNewlines } from "@/modules/problems/render";
import { MAX_BODY_LENGTH, MAX_FILE_TITLE_LENGTH, MAX_TITLE_LENGTH } from "./limits";
import { isMaterialCategory } from "@/lib/material-kinds";
import type { MaterialInput } from "./service";
import { formatNumber } from "@/lib/format-number";

// 자료 API의 요청 본문 검사. 알 수 없는 키는 조용히 무시하지 않고 400이다.

/** 본문 JSON 읽기 한도: 본문 5만 자(한 글자 최대 4바이트)와 JSON 이스케이프를 담는다. */
export const MATERIAL_BODY_MAX_BYTES = 256 * 1024;

function bodyMdField(body: Record<string, unknown>): string {
  const raw = body.bodyMd;
  if (typeof raw !== "string") throw invalid(`본문은 ${formatNumber(MAX_BODY_LENGTH, "ko-KR")}자 이하의 글자여야 합니다.`);
  // 줄바꿈은 \n으로 통일해 저장한다(\r 단독도 마크다운 파서에는 줄 끝이다, problems/render.ts의 normalizeNewlines).
  const value = normalizeNewlines(raw);
  // Postgres는 NUL 문자를 저장하지 못한다(저장하려 하면 500이 되므로 여기서 400으로 거른다).
  if ([...value].length > MAX_BODY_LENGTH || value.includes("\u0000")) {
    throw invalid(`본문은 ${formatNumber(MAX_BODY_LENGTH, "ko-KR")}자 이하의 글자여야 합니다.`);
  }
  return value;
}

function categoryField(body: Record<string, unknown>): MaterialInput["category"] {
  if (!isMaterialCategory(body.category)) throw invalid("분류를 영상자료와 문서자료 중에서 골라 주세요.");
  return body.category;
}

export function parseMaterialCreate(body: Record<string, unknown>): MaterialInput {
  onlyKeys(body, ["category", "title", "bodyMd", "pinned", "published"]);
  return {
    category: categoryField(body),
    title: textField(body, "title", "제목", MAX_TITLE_LENGTH),
    bodyMd: body.bodyMd === undefined ? "" : bodyMdField(body),
    pinned: optionalBoolField(body, "pinned", "고정") ?? false,
    published: optionalBoolField(body, "published", "공개") ?? false,
  };
}

export function parseMaterialPatch(body: Record<string, unknown>): Partial<MaterialInput> {
  onlyKeys(body, ["category", "title", "bodyMd", "pinned", "published"]);
  const patch: Partial<MaterialInput> = {};
  if (body.category !== undefined) patch.category = categoryField(body);
  if (body.title !== undefined) patch.title = textField(body, "title", "제목", MAX_TITLE_LENGTH);
  if (body.bodyMd !== undefined) patch.bodyMd = bodyMdField(body);
  const pinned = optionalBoolField(body, "pinned", "고정");
  if (pinned !== undefined) patch.pinned = pinned;
  const published = optionalBoolField(body, "published", "공개");
  if (published !== undefined) patch.published = published;
  if (Object.keys(patch).length === 0) throw invalid("바꿀 항목이 없습니다.");
  return patch;
}

export type AttachBody = { kind: "link"; url: string; title: string | null } | { kind: "blob"; blobId: string; title: string | null };

/** 첨부 JSON: 링크(`url`) 또는 이미 올린 파일(`blobId`) 중 정확히 하나. */
export function parseAttach(body: Record<string, unknown>): AttachBody {
  onlyKeys(body, ["url", "blobId", "title"]);
  const title = optionalTextField(body, "title", "첨부 이름", MAX_FILE_TITLE_LENGTH) ?? null;
  if ((body.url === undefined) === (body.blobId === undefined)) throw invalid("url(링크)과 blobId(올린 파일) 중 하나만 보내 주세요.");
  if (body.url !== undefined) {
    if (typeof body.url !== "string") throw invalid("url은 글자여야 합니다.");
    return { kind: "link", url: body.url, title };
  }
  return { kind: "blob", blobId: bodyId(body.blobId, "blobId"), title };
}

export function parseFileTitle(body: Record<string, unknown>): string {
  onlyKeys(body, ["title"]);
  return textField(body, "title", "첨부 이름", MAX_FILE_TITLE_LENGTH);
}

export function parseOrder(body: Record<string, unknown>): string[] {
  onlyKeys(body, ["order"]);
  if (!Array.isArray(body.order) || body.order.length === 0 || body.order.length > 100) throw invalid("order는 첨부 id의 목록이어야 합니다.");
  return body.order.map((id) => bodyId(id, "order의 id"));
}
