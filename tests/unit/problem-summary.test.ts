import { describe, expect, it } from "vitest";
import { excerptOf } from "@/modules/problems/excerpt";
import { problemSummary } from "@/modules/sheets/problem-cells";

// problem_ref 셀의 요약(이슈 110): 서버가 문항에서 만드는 평문 한 줄.
const unit = { section: "1-1", title: "다항식" };

describe("problemSummary", () => {
  it("소단원 · 난이도 · 본문 앞부분을 ' · '로 잇는다", () => {
    expect(problemSummary({ difficulty: "low", bodyMd: "다음을 계산하시오.", unit })).toBe("1-1 다항식 · 하 · 다음을 계산하시오.");
    expect(problemSummary({ difficulty: "high", bodyMd: "x", unit })).toBe("1-1 다항식 · 상 · x");
  });

  it("본문의 그림 문법은 [그림]으로, 줄바꿈·연속 공백은 공백 하나로 줄이고 40자에서 자른다", () => {
    const body = `그림을 보고\n\n답하시오.   ![도형](blob:6f1f2f2a-0000-4000-8000-000000000000) ${"가".repeat(60)}`;
    const summary = problemSummary({ difficulty: "mid", bodyMd: body, unit });
    expect(summary.startsWith("1-1 다항식 · 중 · 그림을 보고 답하시오. [그림] 가")).toBe(true);
    expect(summary).not.toContain("blob:");
    expect(summary).not.toContain("\n");
    expect([...summary.split(" · ")[2]]).toHaveLength(41); // 40자 + 말줄임표
    expect(summary.endsWith("…")).toBe(true);
  });

  it("긴 소단원 이름은 40자에서 자르고, 본문이 비어 있으면 그 부분을 뺀다", () => {
    const long = problemSummary({ difficulty: "low", bodyMd: "  ", unit: { section: "2-3", title: "나".repeat(80) } });
    const [unitPart, level] = long.split(" · ");
    expect([...unitPart]).toHaveLength(41);
    expect(level).toBe("하");
    expect(long.split(" · ")).toHaveLength(2);
  });
});

describe("excerptOf", () => {
  it("기본은 80자", () => {
    expect([...excerptOf("가".repeat(100))]).toHaveLength(81);
    expect(excerptOf("짧은 글")).toBe("짧은 글");
  });
});
