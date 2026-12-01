import { describe, expect, it } from "vitest";
import { isOpen, type AccessTab } from "@/modules/access";

// 3단계의 isOpen은 항상 열림을 돌려주는 자리 구현이다(ADR 0022 6절). 판정 로직은 4단계가 이 함수 안에 채운다.
// 이 시험은 4단계가 시그니처(courseId, tab, now → Promise<boolean>)를 바꾸지 못하게 고정하는 역할도 한다.

const TABS: AccessTab[] = ["materials", "problems", "portfolio", "assessment", "ai"];
const COURSE = "00000000-0000-4000-8000-000000000001";

describe("access.isOpen (3단계 자리 구현)", () => {
  it("모든 탭에서 시각과 상관없이 열려 있다", async () => {
    for (const tab of TABS) {
      for (const now of [new Date("2026-12-01T00:00:00+09:00"), new Date("2026-12-06T03:00:00+09:00"), new Date(0)]) {
        expect(await isOpen(COURSE, tab, now)).toBe(true);
      }
    }
  });

  it("Promise<boolean>을 돌려준다(4단계가 DB를 읽어도 호출부가 바뀌지 않는다)", () => {
    const result = isOpen(COURSE, "assessment", new Date());
    expect(result).toBeInstanceOf(Promise);
    expect(isOpen.length).toBe(3);
  });
});
