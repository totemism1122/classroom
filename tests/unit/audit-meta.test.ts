import { describe, expect, it } from "vitest";
import { assertNoSecrets } from "@/modules/audit";

describe("감사 로그 meta 방어 장치 (키 이름 기준)", () => {
  it("비밀로 보이는 키는 거부하고 키 경로만 알린다 (값은 오류에 싣지 않는다)", () => {
    const secret = "S3CRET-VALUE-XYZ";
    for (const key of ["code", "studentCode", "login_code", "token", "sessionToken", "password", "newPassword", "validator", "totp", "totpSecret", "secret", "pepper", "codeHash", "cookie", "authorization"]) {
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

  it("평범한 키는 통과한다", () => {
    expect(() => assertNoSecrets({ reason: "reissue", count: 3, from: { number: 4 }, list: [1, 2] })).not.toThrow();
    expect(() => assertNoSecrets(undefined)).not.toThrow();
    expect(() => assertNoSecrets(null)).not.toThrow();
  });
});
