import { randomBytes, timingSafeEqual } from "node:crypto";
import { hmacSha256 } from "./secret";

// ADR 0012: rate limit용 기기 키. 로그인 응답에서 심고, 없거나 형식이 틀리면 새로 준다.
// 로그인에 성공한 기기의 쿠키 값은 `<did>.<issuedDay>.<tag>`로 서명해 신뢰 기기로 표시한다(IP 잠금 중에도 시도할 수 있다).
// issuedDay는 발급일(서울 기준, epoch 일수)이고, 발급 후 TRUST_DAYS일이 지나면 서명이 맞아도 일반 did로 취급한다.
export const DID_COOKIE = "__Host-classroom_did";
export const DID_MAX_AGE_SECONDS = 365 * 24 * 3600;
/** 신뢰 표시의 유효 기간(일). 재발급해도 발급일을 유지하므로 연장되지 않는다. */
export const TRUST_DAYS = 90;

const DID_PATTERN = /^[A-Za-z0-9_-]{22}$/; // 16바이트의 base64url

export function generateDid(): string {
  return randomBytes(16).toString("base64url");
}

export function isValidDid(value: string | undefined): value is string {
  return value !== undefined && DID_PATTERN.test(value);
}

const tagOf = (did: string, issuedDay: number) => hmacSha256("trusted-did", `${did}.${issuedDay}`, "base64url");

/** 신뢰 기기 쿠키 값: `<did>.<issuedDay>.<tag>` */
export function signDid(did: string, issuedDay: number): string {
  return `${did}.${issuedDay}.${tagOf(did, issuedDay)}`;
}

export type DeviceCookie = {
  /** 기기 키(login_attempts)는 tag를 뺀 did만으로 만든다. 신뢰 여부와 상관없이 같은 기기 행이 된다. */
  did: string;
  trusted: boolean;
  /** 신뢰 기기일 때만: 다시 내려줄 때 이 값을 유지한다(만료를 연장하지 않는다). */
  issuedDay?: number;
};

const ISSUED_DAY = /^(0|[1-9][0-9]{0,6})$/;

/**
 * 쿠키 값을 읽는다. did 부분이 형식에 맞지 않으면 undefined(새로 발급).
 * 서명이 없거나 틀리거나(위조), 발급일이 미래이거나, 발급 후 TRUST_DAYS일이 지났으면 신뢰하지 않는 일반 did로 강등한다.
 * tag 비교는 상수 시간이다. today는 서울 기준 epoch 일수(seoulEpochDay).
 */
export function parseDeviceCookie(value: string | undefined, today: number): DeviceCookie | undefined {
  if (value === undefined) return undefined;
  const [did, day, tag, ...extra] = value.split(".");
  if (!isValidDid(did)) return undefined;
  if (day === undefined || tag === undefined || extra.length > 0 || !ISSUED_DAY.test(day)) return { did, trusted: false };
  const issuedDay = Number(day);
  if (issuedDay > today || today - issuedDay > TRUST_DAYS) return { did, trusted: false };
  const given = Buffer.from(tag, "utf8");
  const expected = Buffer.from(tagOf(did, issuedDay), "utf8");
  const valid = given.length === expected.length && timingSafeEqual(given, expected);
  return valid ? { did, trusted: true, issuedDay } : { did, trusted: false };
}

export function didCookie(value: string): string {
  return [`${DID_COOKIE}=${value}`, `Max-Age=${DID_MAX_AGE_SECONDS}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"].join("; ");
}
