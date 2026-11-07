import { timingSafeEqual } from "node:crypto";
import { TRUST_DAYS, generateDid, isValidDid } from "./device";
import { hmacSha256 } from "./secret";

// ADR 0017, 0021: 교사 신뢰 기기 표시. 학생의 did 쿠키(ADR 0012)와 쿠키·서명 범위가 모두 따로다.
// 값은 `<tdid>.<teacherId>.<issuedDay>.<tag>`. tag = HMAC("trusted-teacher-device", tdid.teacherId.issuedDay.passwordChangedAt).
// passwordChangedAt은 teachers.password_changed_at(밀리초)이라 비밀번호를 바꾸거나 reset·복구하면 이전 표시는 모두 무효가 된다.
// 쿠키에는 passwordChangedAt을 싣지 않는다: 서버가 DB 값으로 다시 계산해 비교한다.
export const TEACHER_DEVICE_COOKIE = "__Host-classroom_tdev";
export const TEACHER_DEVICE_MAX_AGE_SECONDS = TRUST_DAYS * 24 * 3600;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISSUED_DAY = /^(0|[1-9][0-9]{0,6})$/;

const tagOf = (tdid: string, teacherId: string, issuedDay: number, passwordChangedAt: Date) =>
  hmacSha256("trusted-teacher-device", `${tdid}.${teacherId}.${issuedDay}.${passwordChangedAt.getTime()}`, "base64url");

/** 기기 식별자: 학생 did와 같은 형식의 CSPRNG 16바이트. 값이 같아도 키 종류(teacher:device)와 서명 용도가 달라 서로 통하지 않는다. */
export const generateTeacherDeviceId = generateDid;

export function signTeacherDevice(tdid: string, teacherId: string, issuedDay: number, passwordChangedAt: Date): string {
  return `${tdid}.${teacherId}.${issuedDay}.${tagOf(tdid, teacherId, issuedDay, passwordChangedAt)}`;
}

export type TeacherDeviceMark = { tdid: string; issuedDay: number };

/**
 * 쿠키 값이 이 교사의 유효한 신뢰 표시이면 기기 식별자와 발급일을, 아니면 undefined를 돌려준다.
 * 형식 오류, 다른 교사의 표시, 서명 불일치(위조·비밀번호를 바꾸기 전 발급), 미래 발급일, 발급 후 TRUST_DAYS일 경과는 모두 undefined다.
 * tag 비교는 상수 시간이다. today는 서울 기준 epoch 일수(seoulEpochDay).
 */
export function parseTeacherDevice(
  value: string | undefined,
  expected: { teacherId: string; passwordChangedAt: Date },
  today: number,
): TeacherDeviceMark | undefined {
  if (value === undefined) return undefined;
  const [tdid, teacherId, day, tag, ...extra] = value.split(".");
  if (extra.length > 0 || tag === undefined || !isValidDid(tdid) || !UUID.test(teacherId) || !ISSUED_DAY.test(day)) return undefined;
  if (teacherId !== expected.teacherId) return undefined;
  const issuedDay = Number(day);
  if (issuedDay > today || today - issuedDay > TRUST_DAYS) return undefined;
  const given = Buffer.from(tag, "utf8");
  const wanted = Buffer.from(tagOf(tdid, expected.teacherId, issuedDay, expected.passwordChangedAt), "utf8");
  return given.length === wanted.length && timingSafeEqual(given, wanted) ? { tdid, issuedDay } : undefined;
}

/** 쿠키 값이 가리키는 교사 id (서명 확인 없음). 형식이 맞지 않으면 undefined. 낡은·무효한 표시를 지울 때 "같은 교사의 것인가"만 보는 데 쓴다. */
export function claimedTeacherId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const [tdid, teacherId, day, tag, ...extra] = value.split(".");
  if (extra.length > 0 || tag === undefined || !isValidDid(tdid) || !UUID.test(teacherId) || !ISSUED_DAY.test(day)) return undefined;
  return teacherId;
}

/** 정식 로그인 응답에서 이 기기의 신뢰 표시 쿠키를 어떻게 할지 (ADR 0017) */
export type DeviceCookieAction = { kind: "set"; value: string } | { kind: "clear" } | { kind: "none" };

export function teacherDeviceCookie(value: string): string {
  return [`${TEACHER_DEVICE_COOKIE}=${value}`, `Max-Age=${TEACHER_DEVICE_MAX_AGE_SECONDS}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"].join("; ");
}

/** 삭제 쿠키: __Host- 접두 규칙에 맞게 Secure·Path=/·Domain 없음으로 같은 이름을 즉시 만료시킨다. */
export function clearedTeacherDeviceCookie(): string {
  return [`${TEACHER_DEVICE_COOKIE}=`, "Max-Age=0", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"].join("; ");
}

/** 응답에 붙일 Set-Cookie 값. 건드리지 않으면 null. */
export function deviceCookieHeader(action: DeviceCookieAction): string | null {
  if (action.kind === "set") return teacherDeviceCookie(action.value);
  return action.kind === "clear" ? clearedTeacherDeviceCookie() : null;
}
