import { describe, expect, it } from "vitest";
import { submitQuestion } from "@/components/sheets/submit-question";

const LOCK = "제출하면 선생님이 재작성을 허용하기 전에는 고칠 수 없습니다.";
const PHOTO = "사진이 아직 올라가는 중입니다. 지금 제출하면 그 사진은 빠집니다.";
const TAB = "다른 탭에 저장하지 않은 글이 있습니다. 그대로 제출하면 그 글은 올라가지 않습니다.";

describe("교사 문구(ADR 0036)", () => {
  it("교사 문구가 맨 위에 오고 고정 안내는 그대로 남는다", () => {
    expect(submitQuestion({ message: "이름을 확인했나요?\n둘째 줄", uploading: true, elsewhere: false })).toBe(`이름을 확인했나요?\n둘째 줄\n\n${LOCK}\n\n${PHOTO} 제출할까요?`);
  });
});

describe("제출 확인창은 하나다", () => {
  it.each([
    ["없음", false, false, `${LOCK} 제출할까요?`],
    ["사진만", true, false, `${LOCK}\n\n${PHOTO} 제출할까요?`],
    ["글만", false, true, `${LOCK}\n\n${TAB} 제출할까요?`],
    ["둘 다", true, true, `${LOCK}\n\n${PHOTO}\n\n${TAB} 제출할까요?`],
  ])("%s", (_name, uploading, elsewhere, expected) => {
    expect(submitQuestion({ uploading, elsewhere })).toBe(expected);
  });
});
