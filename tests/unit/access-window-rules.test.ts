import { describe, expect, it } from "vitest";
import { MAX_WINDOWS_PER_TAB, overlapping, windowErrors } from "@/modules/access/window-rules";

// 시간표 구간의 검사(이슈 310): 서버(access/input.ts)와 교사 화면이 같은 규칙을 쓴다.
const w = (weekday: number, start: string, end: string) => ({ weekday, start, end });

describe("windowErrors", () => {
  it("올바른 구간(1분짜리·하루 끝까지 포함)과 겹치는 구간은 통과한다", () => {
    expect(windowErrors([w(1, "09:00", "09:01"), w(1, "00:00", "23:59")])).toEqual([]);
  });

  it("시작이 끝보다 빠르지 않으면(같음·자정 넘김) 알린다", () => {
    expect(windowErrors([w(1, "09:00", "09:00"), w(2, "23:00", "01:00")])).toEqual([
      "1번째 구간은 시작이 끝보다 빨라야 합니다(자정을 넘는 구간은 없습니다).",
      "2번째 구간은 시작이 끝보다 빨라야 합니다(자정을 넘는 구간은 없습니다).",
    ]);
  });

  it("비운 시각·24:00, 같은 요일·시작, 50개 초과를 알린다", () => {
    expect(windowErrors([w(1, "", "10:00"), w(1, "09:00", "24:00")])).toEqual([
      "1번째 구간의 시각은 00:00~23:59 형식(HH:MM)이어야 합니다.",
      "2번째 구간의 시각은 00:00~23:59 형식(HH:MM)이어야 합니다.",
    ]);
    expect(windowErrors([w(1, "09:00", "10:00"), w(1, "09:00", "11:00")])).toEqual(["2번째 구간의 요일·시작이 앞의 구간과 같습니다."]);
    const many = Array.from({ length: MAX_WINDOWS_PER_TAB + 1 }, (_, i) => w(1, `00:${String(i).padStart(2, "0")}`, "01:00"));
    expect(windowErrors(many)).toEqual([`구간은 탭마다 ${MAX_WINDOWS_PER_TAB}개까지입니다.`]);
  });
});

describe("overlapping", () => {
  it("같은 요일에서 시간이 겹칠 때만 참이다(맞닿음은 아니다)", () => {
    expect(overlapping([w(1, "09:00", "10:00"), w(1, "09:30", "11:00")])).toBe(true);
    expect(overlapping([w(1, "09:00", "12:00"), w(1, "10:00", "11:00")])).toBe(true);
    expect(overlapping([w(1, "09:00", "10:00"), w(1, "10:00", "11:00"), w(2, "09:00", "10:00")])).toBe(false);
  });
});
