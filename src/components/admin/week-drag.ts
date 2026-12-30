import { formatClock, parseClock } from "@/lib/time";
import type { ClockWindow } from "@/modules/access/settings";

// 시간표를 끌어서 지정할 때의 계산(이슈 310). 위치는 하루 안의 분이고, 결과는 입력 칸과 같은 "HH:MM" 값이다.

export const DAY_MINUTES = 24 * 60;
const LAST_MINUTE = DAY_MINUTES - 1; // 끝 시각의 상한 23:59
const SNAP = 10;

export type DragMode = "create" | "move" | "start" | "end";
/** 끌기 시작한 곳, 지금 곳, 지금 놓인 요일 */
export type DragTo = { weekday: number; from: number; to: number };

const snap = (minute: number) => Math.round(minute / SNAP) * SNAP;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const minutesOf = (clock: string) => parseClock(clock)! / 60;
const toWindow = (weekday: number, start: number, end: number): ClockWindow => ({ weekday, start: formatClock(start * 60), end: formatClock(end * 60) });

/** 끌고 있는 구간의 값. `before`는 끌기 전 구간(새로 만들 때는 없다). 길이가 0인 새 구간은 null이다. */
export function draggedWindow(mode: DragMode, { weekday, from, to }: DragTo, before?: ClockWindow): ClockWindow | null {
  if (!before) {
    const [start, end] = [from, to].map((m) => clamp(snap(m), 0, LAST_MINUTE)).sort((a, b) => a - b);
    return start === end ? null : toWindow(weekday, start, end);
  }
  const start = minutesOf(before.start);
  const end = minutesOf(before.end);
  if (mode === "move") {
    const moved = clamp(start + snap(to - from), 0, LAST_MINUTE - (end - start));
    return toWindow(weekday, moved, moved + (end - start));
  }
  // 손잡이는 끝에서 떨어져 있으므로 누른 곳이 아니라 끈 거리를 더한다. 거의 움직이지 않았으면 분 단위 값을 그대로 둔다.
  const edge = (minute: number) => (snap(to - from) === 0 ? minute : snap(minute + to - from));
  if (mode === "start") return toWindow(before.weekday, clamp(edge(start), 0, Math.max(0, end - SNAP)), end);
  return toWindow(before.weekday, start, clamp(edge(end), Math.min(LAST_MINUTE, start + SNAP), LAST_MINUTE));
}

export type Range = { from: number; to: number };

/** 표에 보이는 시각 범위(분). 보통은 07~22시만 보여 좁은 화면에서도 구간이 구분되게 하고, 밖의 구간이 있으면 시간 단위로 넓힌다. */
export function visibleRange(windows: readonly ClockWindow[], wholeDay: boolean): Range {
  if (wholeDay) return { from: 0, to: DAY_MINUTES };
  const clocked = windows.map((w) => [parseClock(w.start), parseClock(w.end)]).filter((w): w is [number, number] => w[0] !== null && w[1] !== null);
  return {
    from: Math.min(7 * 60, ...clocked.map(([start]) => Math.floor(start / 3600) * 60)),
    to: Math.max(22 * 60, ...clocked.map(([, end]) => Math.ceil(end / 3600) * 60)),
  };
}
