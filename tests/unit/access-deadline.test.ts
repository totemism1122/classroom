import { describe, expect, it } from "vitest";
import { effectiveDeadline, isBeforeDeadline } from "@/modules/access/rules";

// 과제별 마감의 순수 판정(ADR 0027 3절): `지금 < 마감`이면 쓸 수 있고 정각부터 닫힌다. 연장은 늦은 쪽이다.
const due = new Date("2027-04-12T01:00:00.000Z");
const at = (ms: number) => new Date(due.getTime() + ms);

describe("isBeforeDeadline", () => {
  it("직전은 열려 있고 정각·직후는 닫힌다", () => {
    const d = { dueAt: due, extendedUntil: null };
    expect(isBeforeDeadline(d, at(-1))).toBe(true);
    expect(isBeforeDeadline(d, at(0))).toBe(false);
    expect(isBeforeDeadline(d, at(1))).toBe(false);
  });

  it("마감이 없으면 늘 열려 있다(연장만 남아 있어도)", () => {
    expect(isBeforeDeadline({ dueAt: null, extendedUntil: null }, at(10 ** 10))).toBe(true);
    expect(isBeforeDeadline({ dueAt: null, extendedUntil: at(-1000) }, at(0))).toBe(true);
    expect(effectiveDeadline({ dueAt: null, extendedUntil: due })).toBeNull();
  });

  it("연장이 늦으면 연장 시각까지, 이르면 원래 마감까지다", () => {
    const later = { dueAt: due, extendedUntil: at(60_000) };
    expect(effectiveDeadline(later)).toEqual(at(60_000));
    expect(isBeforeDeadline(later, at(59_999))).toBe(true);
    expect(isBeforeDeadline(later, at(60_000))).toBe(false);
    const earlier = { dueAt: due, extendedUntil: at(-60_000) };
    expect(effectiveDeadline(earlier)).toEqual(due);
    expect(isBeforeDeadline(earlier, at(-1))).toBe(true);
  });
});
