import { describe, expect, it } from "vitest";
import { createSseParser } from "@/components/ai/sse";

describe("AI 응답 SSE 해석", () => {
  it("한 청크의 여러 이벤트를 차례로 돌려준다", () => {
    const parse = createSseParser();
    const events = parse('data: {"type":"start","threadId":"t"}\n\ndata: {"type":"text","text":"안녕"}\n\n');
    expect(events).toEqual([
      { type: "start", threadId: "t" },
      { type: "text", text: "안녕" },
    ]);
  });

  it("줄 중간에서 끊긴 청크는 다음 청크와 이어 해석한다", () => {
    const parse = createSseParser();
    expect(parse('data: {"type":"te')).toEqual([]);
    expect(parse('xt","text":"가"}\n')).toEqual([]);
    expect(parse("\ndata: {\"type\":\"done\"}\n\n")).toEqual([{ type: "text", text: "가" }, { type: "done" }]);
  });

  it("깨진 JSON·data가 아닌 줄은 버린다", () => {
    const parse = createSseParser();
    expect(parse('data: {oops}\n\n: ping\n\ndata: {"type":"done"}\n\n')).toEqual([{ type: "done" }]);
  });
});
