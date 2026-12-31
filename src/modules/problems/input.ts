import type { ProblemDifficulty } from "@/generated/prisma/enums";
import { withJosa } from "@/lib/josa";
import { invalid } from "@/modules/courses/input";
import { normalizeNewlines } from "./render";
import { DIFFICULTIES } from "./units";
import { formatNumber } from "@/lib/format-number";

// 소단원·문항 요청 값 검사. 오류는 모두 HttpError(400)라 apiRoute가 응답으로 바꾼다.

/** 문항 요청 본문 상한: 마크다운 세 필드 × 20,000자(한글은 UTF-8 3바이트) + JSON 여유 */
export const PROBLEM_REQUEST_MAX_BYTES = 512 * 1024;

/** 마크다운 본문 하나(들여쓰기가 뜻을 가지므로 다듬지 않는다). NUL은 PostgreSQL이 저장하지 못하므로 거부한다. 길이는 글자(코드 포인트) 수. */
export function markdownField(body: Record<string, unknown>, key: string, label: string, maxChars: number, required: boolean): string | undefined {
  const value = body[key];
  if (value === undefined) {
    if (required) throw invalid(`${withJosa(label, "이/가")} 필요합니다.`);
    return undefined;
  }
  // 줄바꿈은 \n으로 통일해 저장한다(\r 단독도 마크다운 파서에는 줄 끝이다, render.ts의 normalizeNewlines). 길이는 통일한 뒤의 글자 수다.
  const text = typeof value === "string" ? normalizeNewlines(value) : value;
  if (typeof text !== "string" || text.includes("\u0000") || [...text].length > maxChars) {
    throw invalid(`${withJosa(label, "은/는")} ${formatNumber(maxChars, "en-US")}자 이하의 글이어야 합니다.`);
  }
  if (required && text.trim() === "") throw invalid(`${withJosa(label, "이/가")} 필요합니다.`);
  return text;
}

export function parseDifficulty(value: unknown, label = "난이도"): ProblemDifficulty {
  if (typeof value !== "string" || !(DIFFICULTIES as readonly string[]).includes(value)) throw invalid(`${label}는 low·mid·high 중 하나여야 합니다.`);
  return value as ProblemDifficulty;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 순서 변경 본문의 ids: 중복 없는 uuid 배열. 현재 목록과 같은 집합인지는 서비스가 본다. */
export function idList(body: Record<string, unknown>, key = "ids"): string[] {
  const value = body[key];
  if (!Array.isArray(value) || value.length > 500 || !value.every((v) => typeof v === "string" && UUID.test(v)) || new Set(value).size !== value.length) {
    throw invalid(`${key}는 중복 없는 id 배열이어야 합니다.`);
  }
  return (value as string[]).map((v) => v.toLowerCase());
}
