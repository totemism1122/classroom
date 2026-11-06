import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRUST_DAYS, generateDid, signDid } from "@/modules/auth/device";
import {
  TEACHER_DEVICE_COOKIE,
  claimedTeacherId,
  clearedTeacherDeviceCookie,
  deviceCookieHeader,
  TEACHER_DEVICE_MAX_AGE_SECONDS,
  generateTeacherDeviceId,
  parseTeacherDevice,
  signTeacherDevice,
  teacherDeviceCookie,
} from "@/modules/auth/teacher-device";
import { TEST_SESSION_SECRET } from "../support/test-secrets";

// ADR 0017: 교사 신뢰 표시의 서명·검증. DB 없이 서명 규칙만 본다.
const TEACHER_A = "11111111-1111-4111-8111-111111111111";
const TEACHER_B = "22222222-2222-4222-8222-222222222222";
const CHANGED_AT = new Date("2026-09-01T00:00:00.000Z");
const TODAY = 20_000;

beforeEach(() => vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET));
afterEach(() => vi.unstubAllEnvs());

const valueFor = (overrides: { tdid?: string; teacherId?: string; day?: number; passwordChangedAt?: Date } = {}) =>
  signTeacherDevice(overrides.tdid ?? generateTeacherDeviceId(), overrides.teacherId ?? TEACHER_A, overrides.day ?? TODAY, overrides.passwordChangedAt ?? CHANGED_AT);
const expectA = { teacherId: TEACHER_A, passwordChangedAt: CHANGED_AT };

describe("parseTeacherDevice", () => {
  it("서명한 값은 그 교사·같은 비밀번호 변경 세대에서 통과하고 기기 식별자와 발급일을 돌려준다", () => {
    const tdid = generateTeacherDeviceId();
    expect(parseTeacherDevice(valueFor({ tdid }), expectA, TODAY)).toEqual({ tdid, issuedDay: TODAY });
  });

  it("다른 교사의 표시는 통과하지 않는다 (서명이 맞아도 교사 id가 다르면 거부)", () => {
    const forB = valueFor({ teacherId: TEACHER_B });
    expect(parseTeacherDevice(forB, expectA, TODAY)).toBeUndefined();
    expect(parseTeacherDevice(forB, { teacherId: TEACHER_B, passwordChangedAt: CHANGED_AT }, TODAY)).toBeDefined();
    // B의 서명 앞부분에서 교사 id만 A로 바꿔도 tag가 맞지 않는다
    const [tdid, , day, tag] = forB.split(".");
    expect(parseTeacherDevice([tdid, TEACHER_A, day, tag].join("."), expectA, TODAY)).toBeUndefined();
  });

  it("비밀번호가 바뀌면(passwordChangedAt이 바뀌면) 이전 표시는 모두 무효다", () => {
    const value = valueFor();
    expect(parseTeacherDevice(value, { teacherId: TEACHER_A, passwordChangedAt: new Date(CHANGED_AT.getTime() + 1) }, TODAY)).toBeUndefined();
  });

  it("tag 변조·형식 오류·빈 값은 거부한다", () => {
    const value = valueFor();
    const [tdid, id, day, tag] = value.split(".");
    expect(parseTeacherDevice(undefined, expectA, TODAY)).toBeUndefined();
    expect(parseTeacherDevice("", expectA, TODAY)).toBeUndefined();
    expect(parseTeacherDevice([tdid, id, day, tag.slice(0, -1) + (tag.endsWith("A") ? "B" : "A")].join("."), expectA, TODAY)).toBeUndefined();
    expect(parseTeacherDevice([tdid, id, day].join("."), expectA, TODAY)).toBeUndefined();
    expect(parseTeacherDevice(`${value}.extra`, expectA, TODAY)).toBeUndefined();
    expect(parseTeacherDevice([tdid, id, "01" + day, tag].join("."), expectA, TODAY)).toBeUndefined();
    expect(parseTeacherDevice([tdid, id, String(Number(day) - 1), tag].join("."), expectA, TODAY)).toBeUndefined(); // 발급일 바꿔치기
    expect(parseTeacherDevice(["short", id, day, tag].join("."), expectA, TODAY)).toBeUndefined();
    expect(parseTeacherDevice([tdid, "not-a-uuid", day, tag].join("."), expectA, TODAY)).toBeUndefined();
  });

  it("학생의 신뢰 did 값은 교사 표시로 읽히지 않는다 (용도·형식이 다르다)", () => {
    const studentValue = signDid(generateDid(), TODAY);
    expect(parseTeacherDevice(studentValue, expectA, TODAY)).toBeUndefined();
    // 학생 서명의 tag를 교사 표시 형식에 끼워 넣어도 거부
    const [did, day, tag] = studentValue.split(".");
    expect(parseTeacherDevice([did, TEACHER_A, day, tag].join("."), expectA, TODAY)).toBeUndefined();
  });

  it("발급일: 오늘·TRUST_DAYS일 전까지 유효, 그 하루 뒤·미래는 무효", () => {
    expect(parseTeacherDevice(valueFor({ day: TODAY }), expectA, TODAY)).toBeDefined();
    expect(parseTeacherDevice(valueFor({ day: TODAY - TRUST_DAYS }), expectA, TODAY)).toBeDefined();
    expect(parseTeacherDevice(valueFor({ day: TODAY - TRUST_DAYS - 1 }), expectA, TODAY)).toBeUndefined();
    expect(parseTeacherDevice(valueFor({ day: TODAY + 1 }), expectA, TODAY)).toBeUndefined();
  });

  it("SESSION_SECRET이 다르면 같은 값이 통과하지 않는다 (서명 키 분리)", () => {
    const value = valueFor();
    vi.stubEnv("SESSION_SECRET", "another-session-secret-0123456789abcdef-123");
    expect(parseTeacherDevice(value, expectA, TODAY)).toBeUndefined();
  });
});

describe("claimedTeacherId (서명 확인 없이 가리키는 교사만 읽는다)", () => {
  it("형식이 맞으면 서명이 틀리거나 만료·비밀번호 변경 전이어도 교사 id를 돌려준다", () => {
    expect(claimedTeacherId(valueFor())).toBe(TEACHER_A);
    expect(claimedTeacherId(valueFor({ teacherId: TEACHER_B, passwordChangedAt: new Date(0), day: 1 }))).toBe(TEACHER_B);
  });

  it("형식이 틀리면 undefined다 (학생 did 값 포함)", () => {
    for (const value of [undefined, "", "garbage", signDid(generateDid(), TODAY), `${valueFor()}.extra`]) {
      expect(claimedTeacherId(value)).toBeUndefined();
    }
  });
});

describe("Set-Cookie 처리", () => {
  it("삭제 쿠키는 같은 이름·Path=/·Secure·HttpOnly에 Max-Age=0이고 값이 비어 있으며 Domain이 없다", () => {
    const line = clearedTeacherDeviceCookie();
    expect(line.split("; ")).toEqual([`${TEACHER_DEVICE_COOKIE}=`, "Max-Age=0", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]);
    expect(line).not.toMatch(/Domain/i);
  });

  it("set은 발급 쿠키, clear는 삭제 쿠키, none은 null", () => {
    expect(deviceCookieHeader({ kind: "set", value: "v" })).toBe(teacherDeviceCookie("v"));
    expect(deviceCookieHeader({ kind: "clear" })).toBe(clearedTeacherDeviceCookie());
    expect(deviceCookieHeader({ kind: "none" })).toBeNull();
  });
});

describe("쿠키", () => {
  it("__Host- 접두 + HttpOnly·Secure·SameSite=Lax·Path=/·Max-Age 90일, Domain 없음", () => {
    expect(TEACHER_DEVICE_COOKIE.startsWith("__Host-")).toBe(true);
    expect(TEACHER_DEVICE_MAX_AGE_SECONDS).toBe(90 * 24 * 3600);
    const line = teacherDeviceCookie("v");
    expect(line.split("; ")).toEqual([`${TEACHER_DEVICE_COOKIE}=v`, `Max-Age=${90 * 24 * 3600}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]);
    expect(line).not.toMatch(/Domain/i);
  });

  it("학생 did 쿠키와 이름이 다르다", () => {
    expect(TEACHER_DEVICE_COOKIE).not.toBe("__Host-classroom_did");
  });
});
