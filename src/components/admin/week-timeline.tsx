"use client";

import { useEffect, useRef, useState } from "react";
import { parseClock } from "@/lib/time";
import type { ClockWindow } from "@/modules/access/settings";
import { MAX_WINDOWS_PER_TAB } from "@/modules/access/window-rules";
import { BTN } from "./ui";
import { draggedWindow, visibleRange, type DragMode, type Range } from "./week-drag";

// 요일·시간을 끌어서 지정하는 표(이슈 310). 입력 칸과 같은 값을 고치는 또 하나의 길이고, 키보드·낭독기는 입력 칸을 쓴다(그래서 aria-hidden).
// 구간의 몸통은 옮기기만 하고, 늘이고 줄이는 손잡이는 선택한 구간의 몸통 바깥에만 보인다(짧은 수업 구간도 옮길 수 있게).
// 손가락·펜: 선택하지 않은 곳은 세로 밀기를 화면 넘기기에 맡기고(touch-pan-y), 선택한 구간만 끌린다(touch-none). 마우스는 바로 끈다.

// 학교 주 순서(월~일)로 보이되, 값은 서버와 같은 0=일…6=토다.
export const WEEKDAYS: { value: number; label: string }[] = [1, 2, 3, 4, 5, 6, 0].map((value) => ({ value, label: `${"일월화수목금토"[value]}요일` }));
/** 이만큼(px) 움직이기 전에는 누른 것으로만 본다 */
const SLOP = 6;
const HANDLE = "absolute inset-y-0 flex w-7 items-center justify-center border-2 border-bg bg-accent text-white cursor-ew-resize";

type Drag = { pointerId: number; mode: DragMode | "press"; index: number; weekday: number; from: number; x: number; y: number; before: ClockWindow[]; range: Range; moved: boolean };
type Props = { label: string; windows: ClockWindow[]; disabled: boolean; onChange: (windows: ClockWindow[]) => void };

const blocksAt = (x: number, y: number) =>
  document.elementsFromPoint(x, y).flatMap((element) => {
    const index = element.closest<HTMLElement>("[data-block]")?.dataset.block;
    return index === undefined ? [] : [Number(index)];
  });
const dayLabel = (weekday: number) => WEEKDAYS.find((d) => d.value === weekday)!.label;

export function WeekTimeline({ label, windows, disabled, onChange }: Props) {
  const [shown, setShown] = useState(false);
  const [wholeDay, setWholeDay] = useState(false);
  // 선택한(마지막으로 만진) 구간. 객체로 두어 지우거나 저장해 목록이 바뀌면 저절로 풀린다.
  const [selected, setSelected] = useState<ClockWindow | null>(null);
  // 끄는 동안에는 눈금을 그대로 둔다
  const [held, setHeld] = useState<Range | null>(null);
  const drag = useRef<Drag | null>(null);

  const range = held ?? visibleRange(windows, wholeDay);
  const percent = (minutes: number) => `${(minutes / (range.to - range.from)) * 100}%`;
  const left = (minute: number) => percent(minute - range.from);
  const hours = Array.from({ length: 24 }, (_, h) => h).filter((h) => h % 3 === 0 && h * 60 >= range.from && h * 60 < range.to);
  const current = selected && windows.includes(selected) ? selected : null;

  const at = (area: Element, event: React.PointerEvent, within: Range) => {
    const box = area.getBoundingClientRect();
    const row = Math.min(WEEKDAYS.length - 1, Math.max(0, Math.floor(((event.clientY - box.top) / box.height) * WEEKDAYS.length)));
    const minute = within.from + ((event.clientX - box.left) / box.width) * (within.to - within.from);
    return { weekday: WEEKDAYS[row].value, minute: Math.min(within.to, Math.max(within.from, minute)) };
  };

  const finish = () => {
    drag.current = null;
    setHeld(null);
  };
  /** 끌던 것을 처음 값으로 되돌린다(Esc·포인터 취소·놓친 단추) */
  const cancel = () => {
    const d = drag.current;
    if (!d) return;
    finish();
    if (!d.moved || d.mode === "press") return;
    onChange(d.before);
    setSelected(d.before[d.index] ?? null);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const down = (event: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || drag.current || event.button !== 0) return;
    const target = event.target as HTMLElement;
    const block = target.closest<HTMLElement>("[data-block]");
    const index = block ? Number(block.dataset.block) : windows.length;
    const edge = target.closest<HTMLElement>("[data-edge]")?.dataset.edge as "start" | "end" | undefined;
    let mode: Drag["mode"] = "create";
    if (block) {
      // 손가락·펜은 선택하지 않은 구간을 누르기만 한다(끌면 화면이 넘어간다)
      mode = edge ?? (event.pointerType === "mouse" || windows[index] === current ? "move" : "press");
    } else {
      setSelected(null);
      if (windows.length >= MAX_WINDOWS_PER_TAB) return;
    }
    const { weekday, minute } = at(event.currentTarget, event, range);
    drag.current = { pointerId: event.pointerId, mode, index, weekday, from: minute, x: event.clientX, y: event.clientY, before: windows, range, moved: false };
    setHeld(range);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    if (event.buttons === 0) return cancel(); // 놓는 것을 놓쳤다
    if (!d.moved && Math.abs(event.clientX - d.x) < SLOP && (d.mode === "create" || Math.abs(event.clientY - d.y) < SLOP)) return;
    d.moved = true;
    if (d.mode === "press") return;
    const now = at(event.currentTarget, event, d.range);
    const value = draggedWindow(d.mode, { weekday: d.mode === "create" ? d.weekday : now.weekday, from: d.from, to: now.minute }, d.before[d.index]);
    setSelected(value);
    if (d.mode === "create") onChange(value ? [...d.before, value] : d.before);
    else onChange(d.before.map((w, i) => (i === d.index ? value! : w)));
  };

  const up = (event: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    if (!d.moved && d.mode !== "create") {
      // 손잡이는 이웃 구간을 덮으므로, 끌지 않고 누르기만 하면 밑에 있는 구간을 고른다
      const under = d.mode === "start" || d.mode === "end" ? blocksAt(event.clientX, event.clientY).find((index) => index !== d.index) : undefined;
      setSelected(d.before[under ?? d.index]);
    }
    finish();
  };

  return (
    <div className="mt-3">
      <button type="button" aria-expanded={shown} onClick={() => setShown((s) => !s)} aria-label={`${label} 끌어서 지정`} className={BTN}>
        끌어서 지정
      </button>
      {shown && (
        <div data-testid="week-timeline" className="mt-2 select-none [-webkit-touch-callout:none]">
          <ul className="list-disc pl-5 text-fg-muted">
            <li>만들기: 빈 곳을 가로로 끕니다.</li>
            <li>옮기기: 마우스는 구간을 바로 끕니다. 손가락·펜은 구간을 눌러 선택한 뒤 끕니다.</li>
            <li>늘이기·줄이기: 구간을 눌러 선택하고 양옆 손잡이를 끕니다. 손잡이에 가린 구간은 먼저 눌러 선택한 뒤 끕니다.</li>
            <li>끄는 중에 Esc를 누르면 되돌립니다. 10분 단위이며 더 잘게는 위 입력 칸에서 고칩니다. 저장해야 반영됩니다.</li>
          </ul>
          <label className="flex min-h-touch items-center gap-2">
            <input type="checkbox" className="size-5" checked={wholeDay} onChange={(event) => setWholeDay(event.target.checked)} />
            <span>하루 전체(0~24시) 보기</span>
          </label>
          <p data-testid="drag-readout" className="min-h-touch py-2">
            {current && `선택: ${dayLabel(current.weekday)} ${current.start}~${current.end}`}
          </p>
          <div aria-hidden className="flex gap-1 md:gap-2">
            <ul className="w-4 shrink-0 pt-6 md:w-14">
              {WEEKDAYS.map((d) => (
                <li key={d.value} className="flex h-row items-center whitespace-nowrap">
                  {d.label[0]}
                  <span className="hidden md:inline">요일</span>
                </li>
              ))}
            </ul>
            <div className="min-w-0 flex-1">
              <div className="relative h-6 text-head text-fg-muted">
                {hours.map((h) => (
                  <span key={h} className="absolute whitespace-nowrap" style={{ left: left(h * 60) }}>
                    {h}시
                  </span>
                ))}
              </div>
              <div
                data-testid="week-area"
                data-from={range.from}
                data-to={range.to}
                className="relative"
                onPointerDown={down}
                onPointerMove={move}
                onPointerUp={up}
                onPointerCancel={cancel}
                onLostPointerCapture={(event) => {
                  // 손가락은 처음에 누른 자식이 잡고 있다가 넘겨주므로, 이 영역이 잃은 것만 본다
                  if (event.target === event.currentTarget) cancel();
                }}
              >
                {WEEKDAYS.map((d) => (
                  <div key={d.value} data-testid={`day-${d.value}`} className={`relative h-row touch-pan-y border-b border-line ${disabled ? "" : "cursor-crosshair"}`}>
                    {hours.map((h) => (
                      <span key={h} className="pointer-events-none absolute inset-y-0 border-l border-line" style={{ left: left(h * 60) }} />
                    ))}
                  </div>
                ))}
                {windows.map((w, index) => {
                  const start = parseClock(w.start);
                  const end = parseClock(w.end);
                  if (start === null || end === null || start >= end) return null; // 입력 칸에서 고치는 중인 값
                  const row = WEEKDAYS.findIndex((d) => d.value === w.weekday);
                  const chosen = w === current && !disabled;
                  return (
                    // 이어진 구간 사이에 경계가 보이게 1px씩 안으로 들인다
                    <div
                      key={index}
                      data-block={index}
                      data-testid="week-block"
                      data-selected={chosen}
                      title={`${w.start}~${w.end}`}
                      className={`absolute my-1 ml-px h-9 rounded border-2 border-accent ${chosen ? "z-10 bg-accent" : "bg-accent-soft"} ${disabled ? "" : `cursor-move ${chosen ? "touch-none" : "touch-pan-y"}`}`}
                      style={{ top: `${(row / WEEKDAYS.length) * 100}%`, left: left(start / 60), width: `calc(${percent((end - start) / 60)} - 2px)` }}
                    >
                      {chosen && (
                        <>
                          <span data-edge="start" data-testid="handle-start" className={`${HANDLE} right-full mr-1 rounded-l`}>
                            ◀
                          </span>
                          <span data-edge="end" data-testid="handle-end" className={`${HANDLE} left-full ml-1 rounded-r`}>
                            ▶
                          </span>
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
