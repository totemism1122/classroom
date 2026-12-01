import { invalid, onlyKeys, optionalBoolField, textField } from "@/modules/courses/input";
import type { ArchivedFilter, TemplatePatch } from "./templates";
import { TITLE_MAX_LENGTH, parseNewSchema } from "./templates";
import type { TemplateSchema } from "./types";

// 템플릿 API의 요청 본문·쿼리 검사. 알 수 없는 키는 조용히 무시하지 않고 400이다. 문서(schema) 검증은 parseTemplateSchema가 하고 오류는 issues로 돌려준다.

/** 본문 JSON 한도: 문서는 jsonb 텍스트로 256KiB 이하이고 JSON 이스케이프(`\uXXXX`)가 더해질 수 있다. */
export const TEMPLATE_BODY_MAX_BYTES = 1024 * 1024;

export function parseTemplateCreate(body: Record<string, unknown>): { title: string; schema: TemplateSchema } {
  onlyKeys(body, ["title", "schema"]);
  const title = textField(body, "title", "제목", TITLE_MAX_LENGTH);
  return { title, schema: parseNewSchema(body.schema) };
}

export function parseTemplatePatch(body: Record<string, unknown>): TemplatePatch {
  onlyKeys(body, ["title", "schema", "published", "archived"]);
  const patch: TemplatePatch = {};
  if (body.title !== undefined) patch.title = textField(body, "title", "제목", TITLE_MAX_LENGTH);
  if (body.schema !== undefined) patch.schema = body.schema;
  const published = optionalBoolField(body, "published", "게시");
  if (published !== undefined) patch.published = published;
  const archived = optionalBoolField(body, "archived", "보관");
  if (archived !== undefined) patch.archived = archived;
  if (Object.keys(patch).length === 0) throw invalid("바꿀 항목이 없습니다.");
  return patch;
}

/** `?archived=exclude|include|only`. 없으면 exclude. */
export function parseArchivedFilter(value: string | null): ArchivedFilter {
  if (value === null || value === "exclude") return "exclude";
  if (value === "include" || value === "only") return value;
  throw invalid("archived는 exclude·include·only 중 하나여야 합니다.");
}
