import { describe, expect, it } from "vitest";
import { CODE_LENGTH } from "@/modules/auth/code-format";
import { codeEntryProblem, formatCodeInput, formatTotpInput } from "@/lib/code-input";

describe("formatCodeInput", () => {
  it("대문자로 바꾸고 공백·하이픈을 무시한다", () => {
    expect(formatCodeInput("abcd-2345")).toBe("ABCD2345");
    expect(formatCodeInput(" ab cd\t23 45\n")).toBe("ABCD2345");
  });
  it("붙여넣은 긴 값은 입력창 한도(코드 길이)까지만 남긴다", () => {
    expect(formatCodeInput("ABCD2345EXTRA")).toBe("ABCD2345");
    expect(formatCodeInput("x".repeat(100))).toHaveLength(CODE_LENGTH);
  });
});

describe("codeEntryProblem", () => {
  it("올바른 코드는 문제 없음", () => {
    expect(codeEntryProblem("ABCD2345")).toBeNull();
  });
  it("8자 미만은 길이 안내", () => {
    expect(codeEntryProblem("")).toBe("코드 8자를 입력해 주세요.");
    expect(codeEntryProblem("ABC")).toBe("코드 8자를 입력해 주세요.");
  });
  it("코드에 쓰지 않는 글자(0 O 1 I L)가 있으면 서버에 보내기 전에 알려 준다(실패 횟수를 아끼기 위해)", () => {
    expect(codeEntryProblem("ABCD2340")).toContain("0, O, 1, I, L");
    expect(codeEntryProblem("ABCD234L")).toContain("0, O, 1, I, L");
  });
});

describe("formatTotpInput", () => {
  it("숫자만 남기고 6자리까지", () => {
    expect(formatTotpInput("123 456")).toBe("123456");
    expect(formatTotpInput("12-34a5678")).toBe("123456");
    expect(formatTotpInput("abc")).toBe("");
  });
});
