import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODE_ALPHABET, CODE_LENGTH, generateCode, hashCode, isWellFormedCode, normalizeCode } from "@/modules/auth/code";

const FORBIDDEN = ["0", "O", "1", "I", "L"];
const TEST_PEPPER = "test-only-pepper-0000000000000000"; // 33바이트

describe("generateCode", () => {
  it("알파벳은 31자이고 금지 문자(0·O·1·I·L)를 포함하지 않는다", () => {
    expect(CODE_ALPHABET).toHaveLength(31);
    expect(new Set(CODE_ALPHABET).size).toBe(31);
    for (const ch of FORBIDDEN) expect(CODE_ALPHABET).not.toContain(ch);
    expect(CODE_ALPHABET).toMatch(/^[A-Z0-9]+$/);
  });

  it("1만 개를 만들어도 길이는 8이고 알파벳 밖 문자·금지 문자가 0개다", () => {
    const codes = Array.from({ length: 10_000 }, () => generateCode());
    expect(CODE_LENGTH).toBe(8);
    expect(codes.filter((c) => c.length !== CODE_LENGTH)).toEqual([]);
    expect(codes.filter((c) => !isWellFormedCode(c))).toEqual([]);
    expect(codes.filter((c) => /[0O1IL]/.test(c))).toEqual([]);
    // 31^8 공간에서 1만 개가 거의 겹치지 않아야 한다(상수 반환 방지)
    expect(new Set(codes).size).toBeGreaterThan(9_990);
  });

  it("모든 알파벳 문자가 나온다 (거부 표집 편향 확인용 최소 검사)", () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 4_000; i++) for (const ch of generateCode()) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    expect(counts.size).toBe(31);
    // 기대값 32000/31 ≈ 1032. 극단적 편향만 잡는다.
    for (const n of counts.values()) {
      expect(n).toBeGreaterThan(800);
      expect(n).toBeLessThan(1300);
    }
  });
});

describe("normalizeCode", () => {
  it("대문자화하고 공백·하이픈을 제거한다", () => {
    expect(normalizeCode("abcd-2345")).toBe("ABCD2345");
    expect(normalizeCode("  ab cd\t23-45\n")).toBe("ABCD2345");
    expect(normalizeCode("ABCD2345")).toBe("ABCD2345");
  });

  it("알파벳 밖 문자는 바꾸지 않고 그대로 둔다 (0↔O 치환 없음)", () => {
    expect(normalizeCode("o0i1l")).toBe("O0I1L");
  });
});

describe("isWellFormedCode", () => {
  it("정규화된 8자 알파벳 코드만 true", () => {
    expect(isWellFormedCode("ABCD2345")).toBe(true);
    expect(isWellFormedCode(generateCode())).toBe(true);
  });

  it("길이가 다르거나 금지 문자·소문자·공백이 있으면 false", () => {
    expect(isWellFormedCode("ABCD234")).toBe(false);
    expect(isWellFormedCode("ABCD23456")).toBe(false);
    expect(isWellFormedCode("ABCD2340")).toBe(false);
    expect(isWellFormedCode("ABCDO345")).toBe(false);
    expect(isWellFormedCode("abcd2345")).toBe(false);
    expect(isWellFormedCode("ABCD 345")).toBe(false);
    expect(isWellFormedCode("")).toBe(false);
  });
});

describe("hashCode (ADR 0008)", () => {
  beforeEach(() => {
    vi.stubEnv("CODE_PEPPER", TEST_PEPPER);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("같은 코드와 pepper면 같은 해시(결정적)이고 Argon2id 형식이다", async () => {
    const a = await hashCode("ABCD2345");
    const b = await hashCode("ABCD2345");
    expect(a).toBe(b);
    expect(a).toMatch(/^\$argon2id\$/);
  });

  it("해시에 코드 평문이 들어 있지 않다", async () => {
    expect(await hashCode("ABCD2345")).not.toContain("ABCD2345");
  });

  it("다른 코드는 다른 해시", async () => {
    expect(await hashCode("ABCD2345")).not.toBe(await hashCode("ABCD2346"));
  });

  it("pepper가 바뀌면 해시가 바뀐다", async () => {
    const before = await hashCode("ABCD2345");
    vi.stubEnv("CODE_PEPPER", "another-test-pepper-11111111111111");
    expect(await hashCode("ABCD2345")).not.toBe(before);
  });

  it("CODE_PEPPER가 없거나 비어 있으면 throw", async () => {
    vi.stubEnv("CODE_PEPPER", "");
    await expect(hashCode("ABCD2345")).rejects.toThrow(/CODE_PEPPER/);
    vi.stubEnv("CODE_PEPPER", undefined);
    await expect(hashCode("ABCD2345")).rejects.toThrow(/CODE_PEPPER/);
  });

  it("고정 코드 + 고정 pepper의 기대 해시가 변하지 않는다 (known-answer)", async () => {
    // node:crypto의 argon2Sync(독립 구현)로 같은 매개변수에서 따로 계산한 값이다.
    // 이 값이 바뀌면 기존 학생 코드가 전부 무효가 되므로 의도한 변경인지 ADR 0008과 함께 확인한다.
    expect(await hashCode("ABCD2345")).toBe(
      "$argon2id$v=19$m=19456,t=2,p=1$Y2xhc3Nyb29tOnN0dWRlbnQtY29kZTp2MQ$pRUM/wklh4C+qXbxL/KDsN8J/n9Gd0i5qlxaP/uE6Xg",
    );
  });

  it("CODE_PEPPER가 32바이트 미만이면 throw, 32바이트면 통과", async () => {
    vi.stubEnv("CODE_PEPPER", "a".repeat(31));
    await expect(hashCode("ABCD2345")).rejects.toThrow(/32/);
    vi.stubEnv("CODE_PEPPER", "a".repeat(32));
    await expect(hashCode("ABCD2345")).resolves.toMatch(/^\$argon2id\$/);
  });

  it("바이트 길이로 센다 (한글 10자 = 30바이트는 거부)", async () => {
    vi.stubEnv("CODE_PEPPER", "가".repeat(10));
    await expect(hashCode("ABCD2345")).rejects.toThrow(/32/);
  });
});
