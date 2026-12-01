import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateDid, isValidDid, nextDidCookie, parseDeviceCookie, signDid } from "@/modules/auth/device";
import { TEST_SESSION_SECRET } from "../support/test-secrets";

// 학생 로그인 응답의 did 쿠키 값 결정 (ADR 0012). 신뢰 표시는 발급일을 유지하고, 새로 발급하면 오늘이 발급일이다.
const TODAY = 20_000;
const DID = generateDid();

beforeEach(() => vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET));
afterEach(() => vi.unstubAllEnvs());

const plain = { did: DID, trusted: false } as const;
const trusted = { did: DID, trusted: true, issuedDay: TODAY - 10 } as const;

describe("nextDidCookie", () => {
  it("쿠키가 없으면 새 did를 준다 (서명 없음, 실패 응답도 마찬가지)", () => {
    for (const result of [{ kind: "invalid" }, { kind: "locked" }, { kind: "ok", trustDevice: false }] as const) {
      const value = nextDidCookie(undefined, result, TODAY);
      expect(isValidDid(value)).toBe(true);
    }
  });

  it("쿠키가 없고 신뢰 표시를 발급하면 새 did에 오늘 날짜로 서명한다", () => {
    const value = nextDidCookie(undefined, { kind: "ok", trustDevice: true }, TODAY);
    expect(parseDeviceCookie(value, TODAY)).toMatchObject({ trusted: true, issuedDay: TODAY });
  });

  it("일반 did는 실패해도 그대로, 성공해도 한도를 넘었으면 그대로", () => {
    expect(nextDidCookie(plain, { kind: "invalid" }, TODAY)).toBe(DID);
    expect(nextDidCookie(plain, { kind: "locked" }, TODAY)).toBe(DID);
    expect(nextDidCookie(plain, { kind: "ok", trustDevice: false }, TODAY)).toBe(DID);
  });

  it("일반 did로 성공하고 한도 안이면 오늘 날짜로 서명한다", () => {
    expect(nextDidCookie(plain, { kind: "ok", trustDevice: true }, TODAY)).toBe(signDid(DID, TODAY));
  });

  it("신뢰 기기는 실패해도 발급일을 유지한 서명을 다시 내려준다 (만료를 연장하지 않는다)", () => {
    expect(nextDidCookie(trusted, { kind: "invalid" }, TODAY)).toBe(signDid(DID, TODAY - 10));
    expect(nextDidCookie(trusted, { kind: "locked" }, TODAY)).toBe(signDid(DID, TODAY - 10));
    expect(nextDidCookie(trusted, { kind: "ok", trustDevice: true }, TODAY)).toBe(signDid(DID, TODAY - 10));
  });

  it("신뢰 기기라도 성공 결과가 trustDevice=false이면 서명을 벗긴다", () => {
    expect(nextDidCookie(trusted, { kind: "ok", trustDevice: false }, TODAY)).toBe(DID);
  });
});
