import { parseClock } from "@/lib/time";

// 시간표 구간의 검사. DB를 읽지 않아 서버(input.ts)와 교사 화면이 같은 규칙과 문구를 쓴다. 열림·닫힘은 판정하지 않는다(rules.ts).

export const MAX_WINDOWS_PER_TAB = 50;
export const TOO_MANY_WINDOWS = `구간은 탭마다 ${MAX_WINDOWS_PER_TAB}개까지입니다.`;

export type WindowInput = { weekday: number; startSec: number; endSec: number };
type Clocked = { weekday: unknown; start: unknown; end: unknown };

/** 구간 하나. 올바르면 값, 아니면 문구다. `seen`은 앞 구간들의 `요일/시작`이고 올바른 구간을 더한다. */
export function checkWindow({ weekday, start, end }: Clocked, index: number, seen: Set<string>): WindowInput | string {
  const nth = `${index + 1}번째 구간`;
  if (typeof weekday !== "number" || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) return `${nth}의 요일은 0(일)~6(토)이어야 합니다.`;
  const startSec = typeof start === "string" ? parseClock(start) : null;
  const endSec = typeof end === "string" ? parseClock(end) : null;
  if (startSec === null || endSec === null) return `${nth}의 시각은 00:00~23:59 형식(HH:MM)이어야 합니다.`;
  if (startSec >= endSec) return `${nth}은 시작이 끝보다 빨라야 합니다(자정을 넘는 구간은 없습니다).`;
  const key = `${weekday}/${startSec}`;
  if (seen.has(key)) return `${nth}의 요일·시작이 앞의 구간과 같습니다.`;
  seen.add(key);
  return { weekday, startSec, endSec };
}

/** 저장하면 서버가 거절할 까닭 전부 */
export function windowErrors(windows: readonly Clocked[]): string[] {
  if (windows.length > MAX_WINDOWS_PER_TAB) return [TOO_MANY_WINDOWS];
  const seen = new Set<string>();
  return windows.map((w, index) => checkWindow(w, index, seen)).filter((result) => typeof result === "string");
}

/** 같은 요일에서 겹치는 구간이 있는가. 서버는 겹침을 받아 합쳐 열므로 알리기만 한다. */
export function overlapping(windows: readonly { weekday: number; start: string; end: string }[]): boolean {
  return windows.some((a, i) => windows.slice(i + 1).some((b) => a.weekday === b.weekday && a.start < b.end && b.start < a.end));
}
