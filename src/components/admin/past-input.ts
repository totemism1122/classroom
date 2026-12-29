"use client";

import { formatSeoulDateTime } from "@/lib/format";
import { parseInstant, seoulMinuteToIso } from "@/lib/time";
import { effectiveDeadline, isBeforeDeadline } from "@/modules/access/rules";

// 마감·연장을 저장하기 전의 확인 문구. 판정은 서버가 다시 한다.

const atOf = (value: string) => parseInstant(seoulMinuteToIso(value));
const isPast = (at: Date, now: Date) => !isBeforeDeadline({ dueAt: at, extendedUntil: null }, now);

/** 마감 입력이 이미 지난 시각인가. */
export function isPastInput(value: string): boolean {
  const at = atOf(value);
  return at !== null && isPast(at, new Date());
}

/** 연장 입력의 확인 문구. 물을 것이 없으면 null. 실제 마감은 원래 마감과 연장 중 늦은 쪽이다. */
export function extensionWarning(value: string, dueAt: string, now: Date = new Date()): string | null {
  const at = atOf(value);
  if (at === null) return null;
  const due = new Date(dueAt);
  if (effectiveDeadline({ dueAt: due, extendedUntil: at })!.getTime() === due.getTime()) {
    return `원래 마감(${formatSeoulDateTime(dueAt)})보다 늦지 않아 효과가 없습니다. 마감은 그대로입니다. 저장할까요?`;
  }
  return isPast(at, now) ? "이미 지난 시각이라 이 학생은 쓸 수 없습니다. 저장할까요?" : null;
}
