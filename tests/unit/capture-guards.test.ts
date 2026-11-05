import { describe, expect, it } from "vitest";
import { isEditableTarget } from "@/components/protect/use-capture-guards";

// 복사·선택·단축키 차단에서 입력 칸은 뺀다(ADR 0018 이력 #54). 브라우저 없이 요소 모양의 객체로 확인한다.
const target = (value: object) => value as unknown as EventTarget;

describe("isEditableTarget", () => {
  it("input·textarea·select와 contenteditable은 입력 칸이다", () => {
    for (const tagName of ["INPUT", "TEXTAREA", "SELECT", "input"]) expect(isEditableTarget(target({ tagName, isContentEditable: false }))).toBe(true);
    expect(isEditableTarget(target({ tagName: "DIV", isContentEditable: true }))).toBe(true);
  });

  it("문항 본문(div·p·canvas)·body·document·window·null은 입력 칸이 아니다", () => {
    for (const tagName of ["DIV", "P", "CANVAS", "BODY", "BUTTON"]) expect(isEditableTarget(target({ tagName, isContentEditable: false }))).toBe(false);
    expect(isEditableTarget(target({}))).toBe(false); // document·window
    expect(isEditableTarget(null)).toBe(false);
  });
});
