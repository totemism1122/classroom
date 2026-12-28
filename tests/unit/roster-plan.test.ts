import { describe, expect, it } from "vitest";
import { planRoster } from "@/modules/courses/roster";

// 이슈 192: 빈 자리에 이름 붙이기(from null)와 기존 학생 이름 변경을 화면이 가를 수 있게, 비활성 여부를 함께 낸다.
describe("planRoster", () => {
  it("이름이 붙거나 바뀌는 번호마다 지금 이름과 비활성 여부를 낸다", () => {
    const plan = planRoster(
      [
        { number: 1, name: null, status: "active" },
        { number: 2, name: "이도윤", status: "active" },
        { number: 3, name: "박서연", status: "inactive" },
        { number: 4, name: "최지우", status: "active" },
      ],
      [
        { number: 1, name: "김하늘" },
        { number: 2, name: "전학생" },
        { number: 3, name: "새학생" },
        { number: 4, name: "최지우" },
      ],
    );
    expect(plan.renamed).toEqual([
      { number: 1, from: null, to: "김하늘", inactive: false },
      { number: 2, from: "이도윤", to: "전학생", inactive: false },
      { number: 3, from: "박서연", to: "새학생", inactive: true },
    ]);
    expect(plan.unchanged).toBe(1);
  });
});
