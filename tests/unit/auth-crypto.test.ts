import { describe, expect, it } from "vitest";
import { constantTimeEqual, sha256Hex } from "@/modules/auth/crypto";

describe("sha256Hex", () => {
  it("SHA-256을 소문자 hex 64자로 돌려준다", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("constantTimeEqual", () => {
  it("같으면 true, 다르면 false", () => {
    expect(constantTimeEqual("same", "same")).toBe(true);
    expect(constantTimeEqual("same", "sama")).toBe(false);
  });

  it("길이가 다르면 false (비교하지 않고)", () => {
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "a")).toBe(false);
  });

  it("바이트 길이로 비교한다: 글자 수가 같아도 UTF-8 길이가 다르면 false", () => {
    expect(constantTimeEqual("가", "a")).toBe(false);
    expect(constantTimeEqual("가", "가")).toBe(true);
  });
});
