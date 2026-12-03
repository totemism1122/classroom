import { describe, expect, it } from "vitest";
import { ACCESS_TABS, isOpen, type AccessTab } from "@/modules/access";

// isOpen의 시그니처(courseId, tab, now → Promise<boolean>)를 고정한다. 판정 표는 access-rules.test.ts(순수 함수)와 tests/db/access-is-open.test.ts(DB 읽기)가 본다.

describe("access.isOpen 시그니처", () => {
  it("인자 셋을 받아 Promise를 돌려준다", () => {
    expect(isOpen.length).toBe(3);
  });

  it("탭 목록은 ADR 0024 2절의 다섯 개다", () => {
    const expected: AccessTab[] = ["materials", "problems", "portfolio", "assessment", "ai"];
    expect([...ACCESS_TABS]).toEqual(expected);
  });
});
