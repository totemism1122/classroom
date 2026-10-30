import { describe, expect, it } from "vitest";
import { buildOtpauthUri, generateTotpSecret } from "@/modules/auth/totp";
import { groupSecret, secretFromOtpauthUri } from "@/lib/otpauth";

describe("secretFromOtpauthUri", () => {
  it("서버가 만든 URI에서 비밀을 꺼낸다", () => {
    const secret = generateTotpSecret();
    expect(secretFromOtpauthUri(buildOtpauthUri("teacher@example.test", secret))).toBe(secret);
  });
  it("otpauth가 아니거나 비밀이 없으면 null", () => {
    expect(secretFromOtpauthUri("https://example.test/?secret=ABC")).toBeNull();
    expect(secretFromOtpauthUri("otpauth://totp/x?issuer=Classroom")).toBeNull();
    expect(secretFromOtpauthUri("not a url")).toBeNull();
  });
});

describe("groupSecret", () => {
  it("읽기 쉽게 4자씩 끊는다", () => {
    expect(groupSecret("ABCDEFGHIJKLMNOP")).toBe("ABCD EFGH IJKL MNOP");
    expect(groupSecret("ABCDEF")).toBe("ABCD EF");
  });
});
