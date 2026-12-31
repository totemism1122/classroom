import { withJosa } from "@/lib/josa";
import { HttpError } from "@/lib/errors";

// 요청 본문·경로 값 검사. 오류는 모두 HttpError라 apiRoute가 응답으로 바꾼다.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const invalid = (message: string) => new HttpError(400, message, "invalid_request");

/** 경로의 id. 형식이 틀리면 없는 것과 같이 404 (강좌 id는 가드가 먼저 403으로 막는다). */
export function pathId(value: string, what: string): string {
  if (!UUID.test(value)) throw new HttpError(404, `${withJosa(what, "을/를")} 찾을 수 없습니다.`);
  return value;
}

/** 본문의 id 값. 형식이 틀리면 400. */
export function bodyId(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw invalid(`${field} 값이 올바르지 않습니다.`);
  return value;
}

export function intField(body: Record<string, unknown>, key: string, label: string, min: number, max: number): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${withJosa(label, "은/는")} ${min}~${max} 사이의 정수여야 합니다.`);
  }
  return value;
}

export function optionalIntField(body: Record<string, unknown>, key: string, label: string, min: number, max: number): number | undefined {
  return body[key] === undefined ? undefined : intField(body, key, label, min, max);
}

export function textField(body: Record<string, unknown>, key: string, label: string, maxLength: number): string {
  const value = body[key];
  const text = typeof value === "string" ? value.normalize("NFC").trim() : "";
  if (text === "" || [...text].length > maxLength || /\p{C}/u.test(text)) {
    throw invalid(`${withJosa(label, "은/는")} 1~${maxLength}자의 글자여야 합니다.`);
  }
  return text;
}

export function optionalTextField(body: Record<string, unknown>, key: string, label: string, maxLength: number): string | undefined {
  return body[key] === undefined ? undefined : textField(body, key, label, maxLength);
}

export function optionalBoolField(body: Record<string, unknown>, key: string, label: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw invalid(`${withJosa(label, "은/는")} true 또는 false여야 합니다.`);
  return value;
}

/** YYYY-MM-DD 날짜 문자열(실제로 있는 날짜만)을 UTC 자정 Date로. */
export function dateField(body: Record<string, unknown>, key: string, label: string): Date {
  const value = body[key];
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00Z`);
    if (!Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)) return date;
  }
  throw invalid(`${withJosa(label, "은/는")} YYYY-MM-DD 형식의 날짜여야 합니다.`);
}

/** 알려진 키만 허용한다. 오타·불필요한 필드는 조용히 무시하지 않고 400. */
export function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw invalid(`알 수 없는 항목입니다: ${extra}`);
}
