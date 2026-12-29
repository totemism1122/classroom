import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExtensionCell } from "@/components/admin/extension-cell";
import { extensionWarning } from "@/components/admin/past-input";

// 연장 저장 전의 확인 문구. 실제 마감은 원래 마감과 연장 중 늦은 쪽이다(ADR 0027 2절). 원래 마감은 10:00, 입력은 한국 시각이다.
const DUE = "2027-04-12T01:00:00.000Z";
const kst = (time: string) => `2027-04-12T${time}`;
const iso = (time: string) => new Date(`${kst(time)}:00+09:00`);
const d = (time: string) => `2027-04-12 ${time}`;

const NONE = null;
const noEffect = `원래 마감(${d("10:00")})보다 늦지 않아 효과가 없습니다. 마감은 그대로 ${d("10:00")}입니다. 저장할까요?`;
const pastNew = "이미 지난 시각이라 이 학생은 쓸 수 없습니다. 저장할까요?";
const removed = (tail: string) => `지금 연장(${d("12:00")})이 없어지고 마감이 ${d("10:00")}이 됩니다.${tail} 저장할까요?`;
const sooner = (to: string, tail: string) => `지금 연장(${d("12:00")})이 앞당겨져 마감이 ${d(to)}이 됩니다.${tail} 저장할까요?`;
const closesNow = " 이 학생은 바로 쓸 수 없습니다.";

describe("extensionWarning", () => {
  it.each([
    // 연장, 지금, 새 시각, 문구
    [null, "09:00", "13:00", NONE], // 연장 없음·늘림
    [null, "10:30", "13:00", NONE],
    [null, "11:00", "10:30", pastNew], // 늘리지만 지난 시각
    [null, "09:00", "09:30", noEffect], // 원래 마감 이전
    [null, "10:30", "09:30", noEffect],
    [null, "09:00", "10:00", noEffect],
    ["12:00", "09:00", "13:00", NONE], // 연장 있음·늘림
    ["12:00", "12:30", "12:15", pastNew],
    ["12:00", "09:00", "11:00", sooner("11:00", "")], // 앞당김
    ["12:00", "10:30", "10:15", sooner("10:15", closesNow)], // 앞당김·지난 시각
    ["12:00", "12:30", "11:00", sooner("11:00", " 이 학생은 지금도 쓸 수 없습니다.")],
    ["12:00", "09:00", "09:30", removed("")], // 원래 마감 이전
    ["12:00", "09:45", "09:30", removed("")],
    ["12:00", "10:30", "09:30", removed(closesNow)],
    ["12:00", "12:30", "09:30", removed(" 이 학생은 지금도 쓸 수 없습니다.")],
    ["12:00", "09:00", "12:00", NONE], // 그대로
    ["09:30", "09:00", "09:00", noEffect], // 효과 없는 연장이 있던 학생
  ])("연장 %s, 지금 %s, 새 시각 %s", (current, now, value, expected) => {
    expect(extensionWarning(kst(value), { dueAt: DUE, extendedUntil: current && iso(current).toISOString() }, iso(now))).toBe(expected);
  });
});

describe("연장 표시", () => {
  const html = (dueAt: string, extendedUntil: string) =>
    renderToStaticMarkup(createElement(ExtensionCell, { who: "가", templateDueAt: DUE, dueAt, extendedUntil, disabled: false, onChange: () => {} }));

  it("실제 마감이 늘어난 학생에게만 연장을 붙이고, 취소는 저장된 연장이 있으면 둔다", () => {
    const later = iso("12:00").toISOString();
    expect(html(later, later)).toContain(">연장</span>");
    const earlier = html(DUE, iso("09:30").toISOString());
    expect(earlier).not.toContain(">연장</span>");
    expect(earlier).toContain("저장된 연장 2027-04-12 09:30(효과 없음)");
    expect(earlier).toContain("연장 취소");
  });
});
