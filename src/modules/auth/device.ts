import { randomBytes } from "node:crypto";

// ADR 0012: rate limit용 기기 키. 로그인 응답에서 심고, 없거나 형식이 틀리면 새로 준다.
export const DID_COOKIE = "__Host-classroom_did";
export const DID_MAX_AGE_SECONDS = 365 * 24 * 3600;

const DID_PATTERN = /^[A-Za-z0-9_-]{22}$/; // 16바이트의 base64url

export function generateDid(): string {
  return randomBytes(16).toString("base64url");
}

export function isValidDid(value: string | undefined): value is string {
  return value !== undefined && DID_PATTERN.test(value);
}

export function didCookie(did: string): string {
  return [`${DID_COOKIE}=${did}`, `Max-Age=${DID_MAX_AGE_SECONDS}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"].join("; ");
}
