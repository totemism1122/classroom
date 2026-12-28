"use client";

import { isBeforeDeadline } from "@/modules/access/rules";
import { parseInstant, seoulMinuteToIso } from "@/lib/time";

/** 마감·연장 입력이 이미 지난 시각인가(확인 문구용). 판정은 서버가 다시 한다. */
export function isPastInput(value: string): boolean {
  const at = parseInstant(seoulMinuteToIso(value));
  return at !== null && !isBeforeDeadline({ dueAt: at, extendedUntil: null }, new Date());
}
