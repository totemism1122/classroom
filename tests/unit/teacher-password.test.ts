import { describe, expect, it } from "vitest";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  TEMP_PASSWORD_ALPHABET,
  TEMP_PASSWORD_LENGTH,
  generateTempPassword,
  hashPassword,
  validateNewPassword,
  verifyPassword,
} from "@/modules/auth/password";

describe("새 비밀번호 정책", () => {
  it("12자 이상 256자 이하만 통과한다", () => {
    expect(MIN_PASSWORD_LENGTH).toBe(12);
    expect(validateNewPassword("a".repeat(11))).toMatchObject({ ok: false });
    expect(validateNewPassword("a".repeat(12))).toEqual({ ok: true });
    expect(validateNewPassword("a".repeat(MAX_PASSWORD_LENGTH))).toEqual({ ok: true });
    expect(validateNewPassword("a".repeat(MAX_PASSWORD_LENGTH + 1))).toMatchObject({ ok: false });
  });

  it("글자 수는 코드 포인트로 센다(한글 12자는 통과, 이모지도 한 글자)", () => {
    expect(validateNewPassword("가나다라마바사아자차카타")).toEqual({ ok: true });
    expect(validateNewPassword("😀".repeat(11))).toMatchObject({ ok: false });
    expect(validateNewPassword("😀".repeat(12))).toEqual({ ok: true });
  });

  it("NUL 문자가 있거나 공백뿐인 비밀번호는 거부한다", () => {
    expect(validateNewPassword("abcdefghijk\u0000l")).toMatchObject({ ok: false });
    expect(validateNewPassword(" ".repeat(20))).toMatchObject({ ok: false });
  });
});

describe("임시 비밀번호", () => {
  it("16자이고 혼동 문자(0 O 1 l I)가 없는 알파벳만 쓴다", () => {
    expect(TEMP_PASSWORD_LENGTH).toBe(16);
    for (const c of "0O1lI") expect(TEMP_PASSWORD_ALPHABET).not.toContain(c);
    expect(TEMP_PASSWORD_ALPHABET).toHaveLength(55);
    expect(new Set(TEMP_PASSWORD_ALPHABET).size).toBe(55);
    for (let i = 0; i < 200; i++) {
      const pw = generateTempPassword();
      expect(pw).toHaveLength(16);
      for (const c of pw) expect(TEMP_PASSWORD_ALPHABET).toContain(c);
    }
  });

  it("매번 다르다", () => {
    expect(new Set(Array.from({ length: 50 }, generateTempPassword)).size).toBe(50);
  });

  it("정책의 최소 길이를 넘는다", () => {
    expect(validateNewPassword(generateTempPassword())).toEqual({ ok: true });
  });
});

describe("Argon2id 해시", () => {
  it("per-hash salt: 같은 비밀번호도 해시가 다르고 둘 다 검증된다", async () => {
    const a = await hashPassword("correct horse battery");
    const b = await hashPassword("correct horse battery");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(a, "correct horse battery")).toBe(true);
    expect(await verifyPassword(b, "correct horse battery")).toBe(true);
    expect(await verifyPassword(a, "wrong horse battery!")).toBe(false);
  });

  it("해시 문자열이 깨져 있으면 false (throw하지 않는다)", async () => {
    expect(await verifyPassword("x", "anything-at-all")).toBe(false);
    expect(await verifyPassword("", "anything-at-all")).toBe(false);
  });
});
