"use client";

import { useRef, useState } from "react";
import { parseClock } from "@/lib/time";
import type { ClockWindow } from "@/modules/access/settings";
import { MAX_WINDOWS_PER_TAB } from "@/modules/access/window-rules";
import { BTN } from "./ui";
import { DAY_MINUTES, draggedWindow, type DragMode } from "./week-drag";

// 요일·시간을 끌어서 지정하는 표(이슈 310). 입력 칸과 같은 값을 고치는 또 하나의 길이고, 키보드·낭독기는 입력 칸을 쓴다(그래서 aria-hidden).
// iPad: 빈 곳은 세로 밀기를 화면 넘기기에 맡기고(touch-pan-y) 가로로 끌 때만 만든다. 구간 위에서는 넘기지 않고 옮긴다(touch-none).

// 학교 주 순서(월~일)로 보이되, 값은 서버와 같은 0=일…6=토다.
export const WEEKDAYS: { value: number; label: string }[] = [1, 2, 3, 4, 5, 6, 0].map((value) => ({ value, label: `${"일월화수목금토"[value]}요일` }));
const HOURS = [0, 3, 6, 9, 12, 15, 18, 21];
/** 이만큼(px) 움직이기 전에는 누른 것으로만 본다 */
const SLOP = 6;

type Drag = { pointerId: number; mode: DragMode; index: number; weekday: number; from: number; x: number; y: number; before: ClockWindow[]; moved: boolean };
type Props = { label: string; windows: ClockWindow[]; disabled: boolean; onChange: (windows: ClockWindow[]) => void };

const percent = (minutes: number) => `${(minutes / DAY_MINUTES) * 100}%`;

export function WeekTimeline({ label, windows, disabled, onChange }: Props) {
  const [shown, setShown] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const drag = useRef<Drag | null>(null);

  const at = (area: Element, event: React.PointerEvent) => {
    const box = area.getBoundingClientRect();
    const row = Math.min(WEEKDAYS.length - 1, Math.max(0, Math.floor(((event.clientY - box.top) / box.height) * WEEKDAYS.length)));
    return { weekday: WEEKDAYS[row].value, minute: ((event.clientX - box.left) / box.width) * DAY_MINUTES };
  };

  const down = (event: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || drag.current || event.button !== 0) return;
    const target = event.target as HTMLElement;
    const block = target.closest<HTMLElement>("[data-block]");
    if (!block && windows.length >= MAX_WINDOWS_PER_TAB) return;
    const { weekday, minute } = at(event.currentTarget, event);
    const mode: DragMode = block ? ((target.dataset.edge as "start" | "end" | undefined) ?? "move") : "create";
    const index = block ? Number(block.dataset.block) : windows.length;
    drag.current = { pointerId: event.pointerId, mode, index, weekday, from: minute, x: event.clientX, y: event.clientY, before: windows, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    if (!d.moved && Math.abs(event.clientX - d.x) < SLOP && (d.mode === "create" || Math.abs(event.clientY - d.y) < SLOP)) return;
    d.moved = true;
    const now = at(event.currentTarget, event);
    const value = draggedWindow(d.mode, { weekday: d.mode === "create" ? d.weekday : now.weekday, from: d.from, to: now.minute }, d.before[d.index]);
    setActive(value ? d.index : null);
    onChange(d.mode === "create" ? (value ? [...d.before, value] : d.before) : d.before.map((w, i) => (i === d.index ? value! : w)));
  };

  const end = (event: React.PointerEvent, cancelled: boolean) => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    drag.current = null;
    setActive(null);
    if (cancelled && d.moved) onChange(d.before);
  };

  const dragged = active === null ? undefined : windows[active];

  return (
    <div className="mt-3">
      <button type="button" aria-expanded={shown} onClick={() => setShown((s) => !s)} aria-label={`${label} 끌어서 지정`} className={BTN}>
        끌어서 지정
      </button>
      {shown && (
        <div data-testid="week-timeline" className="mt-2 select-none [-webkit-touch-callout:none]">
          <p className="text-fg-muted">빈 곳을 가로로 끌면 구간이 생깁니다. 구간을 끌어 옮기고, 양 끝을 끌어 늘이거나 줄입니다. 10분 단위이며 더 잘게는 위 입력 칸에서 고칩니다. 저장해야 반영됩니다.</p>
          <p data-testid="drag-readout" className="min-h-touch py-2">
            {dragged && `${WEEKDAYS.find((d) => d.value === dragged.weekday)!.label} ${dragged.start}~${dragged.end}`}
          </p>
          <div aria-hidden className="flex gap-2">
            <ul className="w-14 shrink-0 pt-6">
              {WEEKDAYS.map((d) => (
                <li key={d.value} className="flex h-row items-center">
                  {d.label}
                </li>
              ))}
            </ul>
            <div className="min-w-0 flex-1 px-2">
              <div className="relative h-6 text-head text-fg-muted">
                {HOURS.map((h) => (
                  <span key={h} className="absolute" style={{ left: percent(h * 60) }}>
                    {h}시
                  </span>
                ))}
              </div>
              <div data-testid="week-area" className="relative" onPointerDown={down} onPointerMove={move} onPointerUp={(e) => end(e, false)} onPointerCancel={(e) => end(e, true)}>
                {WEEKDAYS.map((d) => (
                  <div key={d.value} data-testid={`day-${d.value}`} className={`relative h-row touch-pan-y border-b border-line ${disabled ? "" : "cursor-crosshair"}`}>
                    {HOURS.map((h) => (
                      <span key={h} className="pointer-events-none absolute inset-y-0 border-l border-line" style={{ left: percent(h * 60) }} />
                    ))}
                  </div>
                ))}
                {windows.map((w, index) => {
                  const start = parseClock(w.start);
                  const stop = parseClock(w.end);
                  if (start === null || stop === null || start >= stop) return null; // 입력 칸에서 고치는 중인 값
                  const row = WEEKDAYS.findIndex((d) => d.value === w.weekday);
                  return (
                    <div
                      key={index}
                      data-block={index}
                      data-testid="week-block"
                      title={`${w.start}~${w.end}`}
                      className={`absolute my-1 h-9 rounded border border-accent bg-accent-soft ${disabled ? "" : "cursor-move touch-none"}`}
                      style={{ top: `${(row / WEEKDAYS.length) * 100}%`, left: percent(start / 60), width: percent((stop - start) / 60) }}
                    >
                      {!disabled && (
                        <>
                          <span data-edge="start" className="absolute inset-y-0 -left-2 w-4 cursor-ew-resize rounded bg-accent" />
                          <span data-edge="end" className="absolute inset-y-0 -right-2 w-4 cursor-ew-resize rounded bg-accent" />
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
