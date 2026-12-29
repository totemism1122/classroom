import { describe, expect, it } from "vitest";
import { restoreBlocked, shownValue } from "@/components/sheets/restore-history";

// ADR 0035 5절(이슈 259): 저장을 끝내지 못하면 되돌리지 않는다.
const clean = { state: "saved" as const, unsaved: false, choice: false };

describe("restoreBlocked", () => {
  it("저장이 끝났으면 막지 않는다", () => {
    expect(restoreBlocked(clean, false)).toBeNull();
  });
  it.each([
    ["사진 올리는 중", clean, true, "사진"],
    ["올리기·버리기 전", { ...clean, choice: true }, false, "올리기·버리기"],
    ["다른 탭의 글", { ...clean, state: "elsewhere" as const }, false, "다른 탭"],
    ["보내지 못한 변경", { ...clean, unsaved: true }, false, "저장하지 못한"],
    ["오프라인", { ...clean, state: "offline" as const }, false, "저장하지 못한"],
  ])("%s이면 이유를 말한다", (_name, snapshot, uploading, word) => {
    expect(restoreBlocked(snapshot, uploading)).toContain(word);
  });
});

describe("shownValue", () => {
  it("칸 값을 글자로 보인다", () => {
    expect(shownValue({ key: "a", label: "가", type: "checkbox" }, true)).toBe("체크함");
    expect(shownValue({ key: "a", label: "가", type: "image" }, ["x", "y"])).toBe("사진 2장");
    expect(shownValue({ key: "a", label: "가", type: "problem_ref" }, { id: "p", state: "open", summary: "요약" })).toBe("요약");
    expect(shownValue({ key: "a", label: "가", type: "problem_ref" }, { id: "p", state: "hidden" })).toBe("비공개 문항");
    expect(shownValue({ key: "a", label: "가", type: "number" }, 0)).toBe("0");
    expect(shownValue({ key: "a", label: "가", type: "text" }, undefined)).toBe("(비어 있음)");
  });
});
