import { describe, expect, it } from "vitest";
import { createSseParser, quotaText, savedNotice, threadIdOf } from "@/components/ai/sse";
import { isUnanswered } from "@/modules/ai/constants";

describe("AI 응답 SSE 해석", () => {
  it("한 청크의 여러 이벤트를 차례로 돌려준다", () => {
    const parse = createSseParser();
    const events = parse('data: {"type":"done","threadId":"t"}\n\ndata: {"type":"text","text":"안녕"}\n\n');
    expect(events).toEqual([
      { type: "done", threadId: "t" },
      { type: "text", text: "안녕" },
    ]);
  });

  it("줄 중간에서 끊긴 청크는 다음 청크와 이어 해석한다", () => {
    const parse = createSseParser();
    expect(parse('data: {"type":"te')).toEqual([]);
    expect(parse('xt","text":"가"}\n')).toEqual([]);
    expect(parse("\ndata: {\"type\":\"done\",\"threadId\":\"t\"}\n\n")).toEqual([{ type: "text", text: "가" }, { type: "done", threadId: "t" }]);
  });

  it("깨진 JSON·data가 아닌 줄은 버린다", () => {
    const parse = createSseParser();
    expect(parse('data: {oops}\n\n: ping\n\ndata: {"type":"done","threadId":"t"}\n\n')).toEqual([{ type: "done", threadId: "t" }]);
  });

  it("이어 갈 스레드 id는 done과 기록된 error에서만 받고, 기록 안 된 error·text에서는 받지 않는다", () => {
    expect(threadIdOf({ type: "done", threadId: "t" })).toBe("t");
    expect(threadIdOf({ type: "error", code: "ai_failed", message: "끊김", threadId: "t" })).toBe("t");
    expect(threadIdOf({ type: "error", code: "ai_failed", message: "실패" })).toBeNull();
    expect(threadIdOf({ type: "text", text: "가" })).toBeNull();
  });

  it("끊긴 뒤 저장 안내는 답 없이 질문만 저장된 경우를 가른다(이슈 253)", () => {
    expect(savedNotice([{ role: "user" }, { role: "assistant" }])).toBe("연결이 끊겼지만 질문과 답은 저장되었습니다.");
    expect(savedNotice([{ role: "user" }])).toContain("답은 받지 못했습니다");
  });

  it("바로 뒤에 답이 없는 질문만 답 없는 질문이다(이슈 264)", () => {
    const messages = [{ role: "user" }, { role: "user" }, { role: "assistant" }, { role: "user" }] as const;
    expect(messages.map((_, i) => isUnanswered(messages, i))).toEqual([true, false, false, true]);
  });

  it("남은 횟수 줄: 막힌 까닭이 횟수보다 먼저다(이슈 270)", () => {
    expect(quotaText({ remaining: 27, blocked: null })).toBe("오늘 27번 남음");
    expect(quotaText({ remaining: 0, blocked: null })).toContain("횟수를 모두");
    expect(quotaText({ remaining: 27, blocked: "daily_cap" })).toContain("오늘 학교 전체");
    expect(quotaText({ remaining: 27, blocked: "monthly_budget" })).toContain("다음 달");
    expect(quotaText({ remaining: 27, blocked: "no_school_days" })).toContain("수업일");
  });

  it("질문이 겹쳐 저장돼도 답의 수만큼 뒤의 질문부터 답이 있다고 본다(같은 대화 안에서만)", () => {
    const marks = (rows: string[]) => {
      const messages = rows.map((r) => ({ role: r[0] === "q" ? "user" : "assistant", threadId: r.slice(1) }));
      return messages.map((_, i) => isUnanswered(messages, i));
    };
    expect(marks(["q", "q", "a"])).toEqual([true, false, false]);
    expect(marks(["q", "q", "a", "a"])).toEqual([false, false, false, false]);
    expect(marks(["q1", "q2", "a2"])).toEqual([true, false, false]);
    expect(marks(["q1", "a2"])).toEqual([true, false]);
  });
});
