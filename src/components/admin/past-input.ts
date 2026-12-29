"use client";

import { formatSeoulDateTime } from "@/lib/format";
import { parseInstant, seoulMinuteToIso } from "@/lib/time";
import { effectiveDeadline, isBeforeDeadline } from "@/modules/access/rules";

// 마감·연장을 저장하기 전의 확인 문구. 판정은 서버가 다시 한다.

const atOf = (value: string) => parseInstant(seoulMinuteToIso(value));
const isEarlier = (at: Date, than: Date) => isBeforeDeadline({ dueAt: than, extendedUntil: null }, at);
const isPast = (at: Date, now: Date) => !isEarlier(now, at);

export const PAST_DUE_CONFIRM = "이미 지난 시각입니다. 연장 시각이 남은 학생은 제외하고 지금 바로 닫힙니다. 저장할까요?";

/** 마감 입력이 이미 지난 시각인가. */
export function isPastInput(value: string): boolean {
  const at = atOf(value);
  return at !== null && isPast(at, new Date());
}

const shown = (date: Date) => formatSeoulDateTime(date.toISOString());
const moved = (before: Date, how: string, after: Date) => `지금 연장(${shown(before)})이 ${how} 마감이 ${shown(after)}이 됩니다.`;
const CLOSES_NOW = " 이 학생은 바로 쓸 수 없습니다.";

type Current = { dueAt: string; extendedUntil: string | null };

/**
 * 연장 입력의 확인 문구. 물을 것이 없으면 null. 저장 뒤의 실제 마감(원래 마감과 연장 중 늦은 쪽)을 지금의 것과 견줘 바뀔 결과를 말한다.
 */
export function extensionWarning(value: string, current: Current, now: Date = new Date()): string | null {
  const at = atOf(value);
  if (at === null) return null;
  const due = new Date(current.dueAt);
  const deadlineWith = (extendedUntil: Date | null) => effectiveDeadline({ dueAt: due, extendedUntil })!;
  const before = deadlineWith(current.extendedUntil === null ? null : new Date(current.extendedUntil));
  const after = deadlineWith(at);

  // 앞당김은 지금 연장이 있을 때만 생긴다.
  if (isEarlier(after, before)) {
    const result = after.getTime() === due.getTime() ? "없어지고" : "앞당겨져";
    const closed = !isPast(after, now) ? "" : isPast(before, now) ? " 이 학생은 지금도 쓸 수 없습니다." : CLOSES_NOW;
    return `${moved(before, result, after)}${closed} 저장할까요?`;
  }
  if (after.getTime() === due.getTime()) return `원래 마감(${shown(due)})보다 늦지 않아 효과가 없습니다. 마감은 그대로 ${shown(due)}입니다. 저장할까요?`;
  return isEarlier(before, after) && isPast(after, now) ? "이미 지난 시각이라 이 학생은 쓸 수 없습니다. 저장할까요?" : null;
}

/** 「연장 취소」로 그 학생이 바로 닫힐 때의 확인 문구. 그렇지 않으면 null. */
export function cancelWarning({ dueAt, extendedUntil }: Current, now: Date = new Date()): string | null {
  if (extendedUntil === null) return null;
  const due = new Date(dueAt);
  const until = new Date(extendedUntil);
  return isPast(due, now) && !isPast(until, now) ? `${moved(until, "없어지고", due)}${CLOSES_NOW} 연장을 취소할까요?` : null;
}

export function extensionSavedText(number: number, until: string | null): string {
  return until === null ? `${number}번 연장을 취소했습니다.` : `${number}번 연장 시각을 저장했습니다.`;
}
