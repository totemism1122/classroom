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

// 서버 "지금"의 단일 출처(ADR 0025). 서버 코드는 `new Date()`·`Date.now()` 대신 now()를 쓴다(정적 시험이 강제한다).
// E2E 시험용 시계는 이 슬롯에 함수를 꽂아서만 켜진다. 꽂는 곳은 src/lib/test-clock-install.ts 하나뿐이고(정적 시험), 가드를 전부 통과해야 한다.
const CLOCK_SLOT = Symbol.for("classroom.serverClock");
type ClockSlot = { [CLOCK_SLOT]?: () => Date };

/** 시험용 시계를 설치한다. 가드를 통과한 test-clock-install.ts만 부른다. 한 번만 설치할 수 있다. */
export function installServerClock(read: () => Date): void {
  const slots = globalThis as ClockSlot;
  if (slots[CLOCK_SLOT]) throw new Error("서버 시계가 이미 설치돼 있다");
  slots[CLOCK_SLOT] = read;
}

/** 현재 시각. Date는 순간(instant)이므로 시간대 정보를 갖지 않는다. 서울 기준 값은 seoulParts/today/weekday로 얻는다. */
export function now(): Date {
  return (globalThis as ClockSlot)[CLOCK_SLOT]?.() ?? new Date();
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

// ---- 날짜·시각 열(date·time(0))과 KST 시각의 변환 (ADR 0024 8절) ----
// Prisma는 `date`·`time(0)` 열을 UTC 기준 Date로 주고받는다. 한국 날짜는 `YYYY-MM-DDT00:00:00Z`, 한국 벽시계 시각은 1970-01-01의 UTC 시·분·초로 쓴다.
// `new Date()`를 그대로 넣거나 로컬 getter(getHours 등)로 읽지 않는다. 한국은 일광절약시간이 없어 UTC+9 고정이다.

const DAY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 3_600_000;

/** 서울 기준 하루 안의 초(0~86399) */
export function secondsOfDay(at: Date = now()): number {
  const { hour, minute, second } = seoulParts(at);
  return hour * 3600 + minute * 60 + second;
}

/** YYYY-MM-DD → `date` 열 값(UTC 자정) */
export function toDateColumn(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

/** `date` 열 값 → YYYY-MM-DD */
export function fromDateColumn(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** 날짜에 일수를 더한다(음수 가능). YYYY-MM-DD 입력·출력. */
export function addDays(date: string, days: number): string {
  return fromDateColumn(new Date(toDateColumn(date).getTime() + days * DAY_MS));
}

/** YYYY-MM-DD의 요일(0=일 … 6=토). 달력 날짜의 성질이라 시간대와 무관하다. */
export function weekdayOfDate(date: string): number {
  return toDateColumn(date).getUTCDay();
}

/** 한국 날짜와 그날의 초로 순간(instant)을 만든다. */
export function seoulInstant(date: string, seconds: number): Date {
  return new Date(toDateColumn(date).getTime() + seconds * 1000 - KST_OFFSET_MS);
}

/** `time(0)` 열 값 → 하루 안의 초 */
export function fromTimeColumn(value: Date): number {
  return value.getUTCHours() * 3600 + value.getUTCMinutes() * 60 + value.getUTCSeconds();
}

/** 하루 안의 초 → `time(0)` 열 값 */
export function toTimeColumn(seconds: number): Date {
  return new Date(Date.UTC(1970, 0, 1, 0, 0, seconds));
}

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "HH:MM"(00:00~23:59) → 하루 안의 초. 형식이 틀리면 null. */
export function parseClock(text: string): number | null {
  const match = CLOCK.exec(text);
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 : null;
}

/** 하루 안의 초 → "HH:MM"(초는 버린다) */
export function formatClock(seconds: number): string {
  return `${String(Math.floor(seconds / 3600)).padStart(2, "0")}:${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}`;
}

const INSTANT = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

/** 오프셋이 있는 ISO 8601 시각 → 순간. 형식이 틀리거나 없는 날짜면 null. */
export function parseInstant(text: string): Date | null {
  const match = INSTANT.exec(text);
  if (!match) return null;
  const day = toDateColumn(match[1]);
  if (Number.isNaN(day.getTime()) || fromDateColumn(day) !== match[1]) return null;
  return new Date(text);
}

/** datetime-local 입력 칸의 한국 "YYYY-MM-DDTHH:MM" → API에 보내는 ISO 문자열(한국은 서머타임이 없다). */
export const seoulMinuteToIso = (value: string): string => `${value}:00+09:00`;

/** 순간 → 한국 "YYYY-MM-DDTHH:MM"(입력 칸의 값). */
export function formatSeoulMinute(at: Date): string {
  const { date, hour, minute } = seoulParts(at);
  return `${date}T${formatClock(hour * 3600 + minute * 60)}`;
}
