import { addDays, seoulInstant, seoulParts, secondsOfDay, weekdayOfDate } from "@/lib/time";

// 시간표 판정의 순수 함수(ADR 0024 2절). DB를 읽지 않고, 읽어 온 자료와 `at`만으로 답한다. 시각 비교는 이 모듈 안에서만 한다(절대 규칙 3).
// 한국 날짜·요일·초는 src/lib/time.ts로 구하고, 구간은 `start <= 지금 < end`(끝은 닫힘)다.

export type OverrideMode = "open" | "closed";

export type WindowRule = {
  /** 0=일 … 6=토 */
  weekday: number;
  /** 하루 안의 초(KST 벽시계) */
  startSec: number;
  endSec: number;
};

/** 한 강좌·한 탭의 판정 자료. overrides는 YYYY-MM-DD(KST) → 값이다. */
export type AccessData = {
  /** manual_opens의 until_at. 없으면 null. 지난 값이어도 그대로 담고 판정이 무시한다. */
  manualUntil: Date | null;
  overrides: ReadonlyMap<string, OverrideMode>;
  windows: readonly WindowRule[];
};

const manualActive = (data: AccessData, at: Date): boolean => data.manualUntil !== null && data.manualUntil.getTime() > at.getTime();

/** 판정 순서: manual_opens 유효 → 그날 override → 시간표가 없으면 열림 → 오늘 요일 구간. */
export function isOpenAt(data: AccessData, at: Date): boolean {
  if (manualActive(data, at)) return true;
  const { date, weekday } = seoulParts(at);
  const override = data.overrides.get(date);
  if (override !== undefined) return override === "open";
  if (data.windows.length === 0) return true;
  const seconds = secondsOfDay(at);
  return data.windows.some((w) => w.weekday === weekday && w.startSec <= seconds && seconds < w.endSec);
}

/** 열어 둔 설정(지금 열기·그날 예외·시간표 창)으로 열려 있는가. 아무 설정 없이 항상 열린 상태는 아니다(수행평가 중 AI 차단, ADR 0024 2절). */
export function isScheduledOpenAt(data: AccessData, at: Date): boolean {
  const configured = manualActive(data, at) || data.windows.length > 0 || data.overrides.has(seoulParts(at).date);
  return configured && isOpenAt(data, at);
}

/** 상태가 바뀌는 다음 순간을 찾는 범위(일). 이 안에 바뀜이 없으면 null이다. */
export const BOUNDARY_HORIZON_DAYS = 8;

/**
 * `at` 뒤에 열림·닫힘이 처음 바뀌는 순간. 구간 시작·끝, 한국 자정(날짜 예외가 바뀐다), 수동 열기 만료가 후보이고
 * 후보마다 openAt(기본 isOpenAt)으로 상태를 보아 현재와 다른 첫 후보를 돌려준다. data.overrides는 `at`부터 horizon일 뒤까지 읽어 와야 한다.
 */
export function nextChange(data: AccessData, at: Date, horizonDays: number = BOUNDARY_HORIZON_DAYS, openAt: typeof isOpenAt = isOpenAt): Date | null {
  const current = openAt(data, at);
  const startDate = seoulParts(at).date;
  const candidates: number[] = [];
  if (data.manualUntil !== null) candidates.push(data.manualUntil.getTime());
  for (let offset = 0; offset <= horizonDays; offset++) {
    const date = addDays(startDate, offset);
    candidates.push(seoulInstant(date, 0).getTime());
    const weekday = weekdayOfDate(date);
    for (const w of data.windows) {
      if (w.weekday !== weekday) continue;
      candidates.push(seoulInstant(date, w.startSec).getTime(), seoulInstant(date, w.endSec).getTime());
    }
  }
  const horizonEnd = seoulInstant(addDays(startDate, horizonDays + 1), 0).getTime();
  const sorted = [...new Set(candidates)].filter((t) => t > at.getTime() && t < horizonEnd).sort((a, b) => a - b);
  for (const t of sorted) {
    const instant = new Date(t);
    if (openAt(data, instant) !== current) return instant;
  }
  return null;
}

/** 과제 하나의 마감 자료(ADR 0027). extendedUntil은 그 학생의 연장 시각이다. */
export type Deadline = { dueAt: Date | null; extendedUntil: Date | null };

/** 그 학생의 실제 마감: 원래 마감과 연장 중 늦은 쪽. 마감이 없으면 연장도 뜻이 없다. */
export function effectiveDeadline({ dueAt, extendedUntil }: Deadline): Date | null {
  if (dueAt === null) return null;
  return extendedUntil !== null && extendedUntil.getTime() > dueAt.getTime() ? extendedUntil : dueAt;
}

/** `지금 < 마감`이면 쓸 수 있다. 마감 정각부터 닫힌다. */
export function isBeforeDeadline(deadline: Deadline, at: Date): boolean {
  const until = effectiveDeadline(deadline);
  return until === null || at.getTime() < until.getTime();
}
