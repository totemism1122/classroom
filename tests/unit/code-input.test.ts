import { describe, expect, it } from "vitest";
import { CODE_LENGTH } from "@/modules/auth/code-format";
import { codeEntryProblem, formatCodeInput, formatTotpInput, nextAutoSubmit } from "@/lib/code-input";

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

describe("nextAutoSubmit", () => {
  it("형식이 맞는 8자가 되면 제출하고 무장을 푼다", () => {
    expect(nextAutoSubmit("ABCD2345", true)).toEqual({ submit: true, armed: false });
  });
  it("7자까지는 제출하지 않고 다시 무장한다", () => {
    expect(nextAutoSubmit("ABCD234", true)).toEqual({ submit: false, armed: true });
    expect(nextAutoSubmit("", false)).toEqual({ submit: false, armed: true });
  });
  it("무장이 풀린 채(제출 뒤·실패 뒤) 같은 8자가 다시 와도 제출하지 않는다", () => {
    expect(nextAutoSubmit("ABCD2345", false)).toEqual({ submit: false, armed: false });
  });
  it("실패 뒤 한 글자를 지웠다가 다시 8자가 되면 다시 제출한다", () => {
    let state = nextAutoSubmit("ZZZZ2222", true); // 제출
    expect(state.submit).toBe(true);
    state = nextAutoSubmit("ZZZZ2222", state.armed); // 같은 값 재통지
    expect(state.submit).toBe(false);
    state = nextAutoSubmit("ZZZZ222", state.armed);
    state = nextAutoSubmit("ZZZZ2222", state.armed);
    expect(state.submit).toBe(true);
  });
  it("형식이 틀린 8자(0·O·1·I·L)는 제출하지 않고 무장을 유지한다", () => {
    expect(nextAutoSubmit("ABCD2340", true)).toEqual({ submit: false, armed: true });
  });
});
