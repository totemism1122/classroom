import { randomBytes, timingSafeEqual } from "node:crypto";
import { hmacSha256 } from "./secret";

// ADR 0012: rate limit용 기기 키. 로그인 응답에서 심고, 없거나 형식이 틀리면 새로 준다.
// 로그인에 성공한 기기의 쿠키 값은 `<did>.<tag>`로 서명해 신뢰 기기로 표시한다(IP 잠금을 받지 않는다).
export const DID_COOKIE = "__Host-classroom_did";
export const DID_MAX_AGE_SECONDS = 365 * 24 * 3600;

const DID_PATTERN = /^[A-Za-z0-9_-]{22}$/; // 16바이트의 base64url

export function generateDid(): string {
  return randomBytes(16).toString("base64url");
}

export function isValidDid(value: string | undefined): value is string {
  return value !== undefined && DID_PATTERN.test(value);
}

const tagOf = (did: string) => hmacSha256(`trusted-did:${did}`, "base64url");

/** 신뢰 기기 쿠키 값: `<did>.<tag>` */
export function signDid(did: string): string {
  return `${did}.${tagOf(did)}`;
}

export type DeviceCookie = {
  /** 기기 키(login_attempts)는 tag를 뺀 did만으로 만든다. 신뢰 여부와 상관없이 같은 기기 행이 된다. */
  did: string;
  trusted: boolean;
};

/**
 * 쿠키 값을 읽는다. did 부분이 형식에 맞지 않으면 undefined(새로 발급).
 * tag가 없거나 틀리면(위조) 신뢰하지 않는 일반 did로 강등한다. tag 비교는 상수 시간이다.
 */
export function parseDeviceCookie(value: string | undefined): DeviceCookie | undefined {
  if (value === undefined) return undefined;
  const dot = value.indexOf(".");
  const did = dot < 0 ? value : value.slice(0, dot);
  if (!isValidDid(did)) return undefined;
  if (dot < 0) return { did, trusted: false };
  const given = Buffer.from(value.slice(dot + 1), "utf8");
  const expected = Buffer.from(tagOf(did), "utf8");
  return { did, trusted: given.length === expected.length && timingSafeEqual(given, expected) };
}

export function didCookie(value: string): string {
  return [`${DID_COOKIE}=${value}`, `Max-Age=${DID_MAX_AGE_SECONDS}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"].join("; ");
}
