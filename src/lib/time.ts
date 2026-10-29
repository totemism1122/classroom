// 서버 시각 기준은 Asia/Seoul (절대 규칙 3). 서버 TZ 환경변수에 기대지 않고 Intl로 계산한다.
// 시각 비교(열림·닫힘 판정)는 여기서 하지 않는다. 그것은 access.isOpen의 몫이다.
// 테스트에서 시계를 바꿀 때는 vi.useFakeTimers({ toFake: ["Date"] }) + vi.setSystemTime(...) 또는 `at` 인자를 쓴다.

export const SEOUL_TZ = "Asia/Seoul";

export type SeoulParts = {
  /** YYYY-MM-DD */
  date: string;
  /** 0=일 … 6=토 */
  weekday: number;
  hour: number;
  minute: number;
  second: number;
};

const formatter = new Intl.DateTimeFormat("en-US", {
  timeZone: SEOUL_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** 현재 시각. Date는 순간(instant)이므로 시간대 정보를 갖지 않는다. 서울 기준 값은 seoulParts/today/weekday로 얻는다. */
export function now(): Date {
  return new Date();
}

export function seoulParts(at: Date = now()): SeoulParts {
  const p: Record<string, string> = {};
  for (const part of formatter.formatToParts(at)) p[part.type] = part.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    weekday: WEEKDAYS.indexOf(p.weekday),
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
  };
}

/** 서울 기준 오늘 날짜 YYYY-MM-DD */
export function today(at: Date = now()): string {
  return seoulParts(at).date;
}

/** 서울 기준 요일 (0=일 … 6=토) */
export function weekday(at: Date = now()): number {
  return seoulParts(at).weekday;
}

/** 서울 기준 날짜를 1970-01-01부터의 일수(정수)로 바꾼다. 단순 계산이며 수업 시간대 검사(access.isOpen)의 대상이 아니다. */
export function seoulEpochDay(at: Date = now()): number {
  const [year, month, day] = today(at).split("-").map(Number);
  return Date.UTC(year, month - 1, day) / 86_400_000;
}
