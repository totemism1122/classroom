import { describe, expect, it } from "vitest";
import { generateSessionToken } from "@/modules/auth/session";
import { generateCode } from "@/modules/auth/code";
import { assertNoSecrets } from "@/modules/audit";

describe("감사 로그 meta 방어 장치: 키 이름 (단어 단위)", () => {
  it("비밀로 보이는 키는 거부하고 키 경로만 알린다 (값은 오류에 싣지 않는다)", () => {
    const secret = "plain-value";
    for (const key of [
      "code", "newCode", "studentCode", "login_code", "token", "sessionToken", "access_token", "password", "newPassword",
      "key", "apiKey", "api_key", "apikey", "credential", "credentials", "pin", "pwd", "codeValue", "codePlain", "code_plain", "codes",
      "validator", "totp", "totpSecret", "secret", "pepper", "codeHash", "passwordHash", "cookie", "authorization", "otp",
    ]) {
      expect(() => assertNoSecrets({ [key]: secret }), key).toThrow(/meta/);
      try {
        assertNoSecrets({ [key]: secret });
      } catch (e) {
        expect((e as Error).message).not.toContain(secret);
        expect((e as Error).message).toContain(key);
      }
    }
  });

  it("중첩 객체와 배열 안의 키도 검사한다", () => {
    expect(() => assertNoSecrets({ a: { b: [{ password: "x" }] } })).toThrow(/a\.b\[0\]\.password/);
  });

  it("오탐 방지: code·token·hash를 부분 문자열로 품은 이름은 통과한다", () => {
    for (const key of [
      "codeIssuedAt", "code_length", "statusCode", "errorCode", "http_status_code", "encoded", "decoded", "barcode", "course",
      "inputTokens", "outputTokens", "reason", "count", "from", "studentNumber", "hashtag", "keyboard", "tokenizer",
    ]) {
      expect(() => assertNoSecrets({ [key]: "ok" }), key).not.toThrow();
    }
  });

  it("평범한 meta는 통과한다", () => {
    expect(() => assertNoSecrets({ reason: "reissue", count: 3, from: { number: 4 }, list: [1, 2] })).not.toThrow();
    expect(() => assertNoSecrets(undefined)).not.toThrow();
    expect(() => assertNoSecrets(null)).not.toThrow();
  });
});

describe("감사 로그 값 검사", () => {
  it("학생 코드 형식(대문자+숫자 8자, 공백·하이픈 제외) 값은 거부한다", () => {
    const code = generateCode();
    for (const value of ["ABCD2345", "ABCD-2345", code, `${code.slice(0, 4)}-${code.slice(4)}`, ` ${code.slice(0, 4)} ${code.slice(4)} `]) {
      expect(() => assertNoSecrets({ note: value }), value).toThrow(/meta\.note/);
    }
  });

  it("소문자가 섞인 영단어는 통과한다 (students·teachers·inactive)", () => {
    for (const value of ["students", "teachers", "inactive", "Teachers", "abcd2345"]) {
      expect(() => assertNoSecrets({ note: value }), value).not.toThrow();
      expect(() => assertNoSecrets(value, "target"), value).not.toThrow();
    }
  });

  it("세션 토큰 형식(base64url 43자 이상)과 SHA-256 hex는 거부한다", () => {
    expect(() => assertNoSecrets({ note: generateSessionToken() })).toThrow(/meta\.note/);
    expect(() => assertNoSecrets({ note: "a".repeat(64) })).toThrow(/meta\.note/);
    expect(() => assertNoSecrets({ note: `rejected ${generateSessionToken()} here` })).toThrow(/meta\.note/);
  });

  it("중첩·배열 안의 문자열 값도 검사하고, 오류에는 값이 없다", () => {
    const token = generateSessionToken();
    let message = "";
    try {
      assertNoSecrets({ a: { list: ["fine", token] } });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("meta.a.list[1]");
    expect(message).not.toContain(token);
  });

  it("target 문자열에도 같은 값 검사를 한다", () => {
    expect(() => assertNoSecrets(generateCode(), "target")).toThrow(/target/);
    expect(() => assertNoSecrets(generateSessionToken(), "target")).toThrow(/target/);
    expect(() => assertNoSecrets("student:3", "target")).not.toThrow();
  });

  it("오탐 방지: 짧은 한글 사유·UUID·번호·날짜·경로는 통과한다", () => {
    for (const value of [
      "분실", "student:3", "11111111-1111-4111-8111-111111111111", "2027-03-02", "수학 1학년 1반", "reissue", "/admin/students/3",
      "코드 재발급", "ABCD", "12345678901",
    ]) {
      expect(() => assertNoSecrets({ note: value }), value).not.toThrow();
    }
  });
});
