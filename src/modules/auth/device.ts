import { randomBytes } from "node:crypto";
import { cookieHeader } from "./cookie";
import { constantTimeEqual } from "./crypto";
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
  return constantTimeEqual(tag, tagOf(did, issuedDay)) ? { did, trusted: true, issuedDay } : { did, trusted: false };
}

/**
 * 로그인 응답에 실을 did 쿠키 값. 쿠키가 없으면 새 did를 만든다(다음 시도부터 이 기기의 실패가 따로 세어진다).
 * 이미 신뢰 표시가 있으면 발급일을 그대로 유지한다(만료를 연장하지 않는다). 성공하고 trustDevice이면 (새로 발급하면 오늘을 발급일로) 서명을 붙이고,
 * 성공했는데 한도를 넘어 trustDevice가 false이면 서명 없는 did로 돌려놓는다.
 * 실패 응답: 유효한 신뢰 표시(device.trusted)는 발급일을 유지해 다시 서명해 내려주고, 그 밖(서명 위조·90일 지남 포함)은 서명 없는 did다.
 * 순수 함수가 아니다: 쿠키가 없으면 난수(generateDid)를, 서명할 때는 SESSION_SECRET HMAC을 쓴다.
 */
export function nextDidCookie(
  device: DeviceCookie | undefined,
  result: { kind: "ok"; trustDevice: boolean } | { kind: "invalid" | "locked" },
  today: number,
): string {
  const did = device?.did ?? generateDid();
  if (result.kind === "ok") return result.trustDevice ? signDid(did, device?.issuedDay ?? today) : did;
  return device?.trusted && device.issuedDay !== undefined ? signDid(did, device.issuedDay) : did;
}

export function didCookie(value: string): string {
  return cookieHeader(DID_COOKIE, value, DID_MAX_AGE_SECONDS);
}
