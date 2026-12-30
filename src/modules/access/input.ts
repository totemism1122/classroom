import { HttpError } from "@/lib/errors";
import { dateField, invalid, onlyKeys } from "@/modules/courses/input";
import { ACCESS_TABS, type AccessTab } from "./index";
import type { OverrideMode } from "./rules";
import { checkWindow, MAX_WINDOWS_PER_TAB, TOO_MANY_WINDOWS, type WindowInput } from "./window-rules";

// 시간표 API의 요청 검사. 오류는 HttpError라 apiRoute가 응답으로 바꾼다.

/** 수동 열기 길이(분). 하루를 넘기지 않는다. */
export const MANUAL_OPEN_MINUTES_MAX = 24 * 60;

const isTab = (value: unknown): value is AccessTab => typeof value === "string" && (ACCESS_TABS as readonly string[]).includes(value);

/** 경로의 탭. 모르는 탭은 없는 경로와 같이 404. */
export function pathTab(value: string): AccessTab {
  if (!isTab(value)) throw new HttpError(404, "탭을 찾을 수 없습니다.");
  return value;
}

/** 본문·질의의 탭. 모르는 탭은 400. */
export function tabValue(value: unknown): AccessTab {
  if (!isTab(value)) throw invalid(`탭은 ${ACCESS_TABS.join(", ")} 중 하나여야 합니다.`);
  return value;
}

/** `{windows: [{weekday, start, end}]}`. start·end는 "HH:MM"(00:00~23:59)이고 start < end, 같은 요일·시작은 한 번만. 빈 배열은 시간표를 지운다. */
export function parseWindows(body: Record<string, unknown>): WindowInput[] {
  onlyKeys(body, ["windows"]);
  const list = body.windows;
  if (!Array.isArray(list)) throw invalid("windows는 배열이어야 합니다.");
  if (list.length > MAX_WINDOWS_PER_TAB) throw invalid(TOO_MANY_WINDOWS);
  const seen = new Set<string>();
  return list.map((item, index) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) throw invalid(`${index + 1}번째 구간이 올바르지 않습니다.`);
    const row = item as Record<string, unknown>;
    onlyKeys(row, ["weekday", "start", "end"]);
    const window = checkWindow({ weekday: row.weekday, start: row.start, end: row.end }, index, seen);
    if (typeof window === "string") throw invalid(window);
    return window;
  });
}

/** `{tab, date: "YYYY-MM-DD", mode: "open"|"closed"}` */
export function parseOverride(body: Record<string, unknown>): { tab: AccessTab; date: Date; mode: OverrideMode } {
  onlyKeys(body, ["tab", "date", "mode"]);
  const mode = body.mode;
  if (mode !== "open" && mode !== "closed") throw invalid("mode는 open 또는 closed여야 합니다.");
  return { tab: tabValue(body.tab), date: dateField(body, "date", "날짜"), mode };
}

/** DELETE 질의 `?tab=&date=` */
export function parseOverrideKey(query: URLSearchParams): { tab: AccessTab; date: Date } {
  return { tab: tabValue(query.get("tab")), date: dateField({ date: query.get("date") }, "date", "날짜") };
}

/** `{tab, minutes}` 지금부터 N분 열기. 1~1440. */
export function parseManualOpen(body: Record<string, unknown>): { tab: AccessTab; minutes: number } {
  onlyKeys(body, ["tab", "minutes"]);
  const minutes = body.minutes;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > MANUAL_OPEN_MINUTES_MAX) {
    throw invalid(`minutes는 1~${MANUAL_OPEN_MINUTES_MAX} 사이의 정수여야 합니다.`);
  }
  return { tab: tabValue(body.tab), minutes };
}
