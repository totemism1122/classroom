"use client";

import { MessageSquareText } from "lucide-react";
import { useEffect, useRef } from "react";
import { SteadyTextarea } from "@/components/steady-textarea";
import type { RowData } from "@/modules/sheets/client/changes";
import { presetProblemId } from "@/modules/sheets/cells";
import { LIMITS, type SheetColumn } from "@/modules/sheets/types";
import { CellEditor } from "./cell-editors";
import { appBarBottom, appBarHeight, arrowKeyHandlers, useTouchWebKit } from "./grid-arrows";
import { floatingPane, keyboardUp, paneMaxHeight } from "./viewport";

// 쓰기 칸(ADR 0040 7절): 표 오른쪽에 붙어 한 행의 모든 칸을 위아래로 놓는다. 값과 저장은 표와 같은 것(onCellChange·onLeave)을 쓴다.
// 페이지의 스크롤 계산(viewport의 placeActiveCell, bottom-notices)은 여기의 초점에 반응하지 않고, 쓰고 있는 칸은 이 칸의 스크롤로 보인다.

type Props = {
  paneRef: React.RefObject<HTMLElement | null>;
  columns: SheetColumn[];
  rows: RowData[];
  /** 열린 행. 행이 없으면 null */
  rowId: string | null;
  disabled: boolean;
  missing: ReadonlySet<string>;
  notes: ReadonlyMap<string, string>;
  cellId: (rowId: string, key: string) => string;
  onOpenRow: (rowId: string) => void;
  onCellChange: (rowId: string, key: string, value: unknown) => void;
  onLeave: () => void;
  /** 긴 글 상자에 초점이 왔다·떠났다(쓰는 중에 열·행이 없어지면 글을 떼어 보관한다, 이슈 205) */
  onWriteStart: (rowId: string, key: string) => void;
  onWrite: (rowId: string, key: string, value: string | null) => void;
  onWriteEnd: () => void;
  onOpenImage: (rowId: string, key: string) => void;
  onOpenProblem: (rowId: string, key: string, kind: "pick" | "view") => void;
  onOpenNote: (rowId: string, key: string) => void;
};

/** 긴 글은 글 상자로 따로 그린다 */
const ignore = () => {};
const BUTTON = "inline-flex min-h-touch flex-1 items-center justify-center rounded border border-line-strong bg-bg px-4 text-head hover:bg-accent-soft aria-disabled:cursor-not-allowed aria-disabled:text-fg-muted";

/** 글 상자의 최소 높이: 세 줄과 안쪽 여백 */
const THREE_LINES = 104;

/** 쓰고 있는 칸(이름과 입력)을 쓰기 칸 안에서 보이게 한다. 다 들어가지 않으면 이름을 위에 맞춘다. */
function revealField(scroller: HTMLElement, focused: Element) {
  const field = focused.closest("[data-field]");
  if (!field) return;
  const view = scroller.getBoundingClientRect();
  const box = field.getBoundingClientRect();
  if (box.top < view.top || box.height > view.height) scroller.scrollTop += box.top - view.top;
  else if (box.bottom > view.bottom) scroller.scrollTop += box.bottom - view.bottom;
}

/**
 * 쓰기 칸에 범위를 벗어난 값을 쓰던 채 행을 옮기는 단추(「앞 행」·「다음 행」·「행 추가」)를 누르면 한 번은 머문다: 되돌렸다는 안내를 보기 전에 행이 바뀌지 않게.
 * 단추의 onPointerDown에 onPress를 걸고, onClick에서 stay()가 참이면 아무것도 하지 않는다.
 */
export function useHoldRejected(paneRef: React.RefObject<HTMLElement | null>) {
  const held = useRef(false);
  const rejected = () => {
    const active = document.activeElement;
    return active instanceof HTMLInputElement && paneRef.current?.contains(active) && active.matches('[aria-invalid="true"]') && active.parentElement?.querySelector('[role="alert"]') ? active : null;
  };
  return {
    onPress: () => {
      held.current = rejected() !== null; // 누르면 초점이 옮겨 가기 전에 본다
    },
    stay: () => {
      const input = rejected(); // iPad Safari는 단추를 눌러도 초점이 남는다
      input?.blur();
      const stay = held.current || input !== null;
      held.current = false;
      return stay;
    },
  };
}

export function WritePane({ paneRef, columns, rows, rowId, disabled, missing, notes, cellId, onOpenRow, onCellChange, onLeave, onWriteStart, onWrite, onWriteEnd, onOpenImage, onOpenProblem, onOpenNote }: Props) {
  const touch = useTouchWebKit();
  const scrollRef = useRef<HTMLDivElement>(null);
  const index = rows.findIndex((r) => r.id === rowId);
  const row = index < 0 ? undefined : rows[index];
  const number = index + 1;
  const previous = rows[index - 1];
  const next = index < 0 ? undefined : rows[index + 1];

  const held = useHoldRejected(paneRef);
  const go = (target: RowData | undefined) => {
    if (!held.stay() && target) onOpenRow(target.id);
  };

  // 접거나 좁아져 사라질 때는 떠나는 것이다: 쓰던 글은 이미 저장기에 있고 바로 저장한다.
  useEffect(() => onLeave, [onLeave]);

  // 칸의 높이를 보이는 영역에 맞춘다. 키보드가 올라오면 sticky가 붙지 않으므로(iPadOS) 보이는 영역에 고정하고, 쓰던 칸을 보인다.
  useEffect(() => {
    const pane = paneRef.current;
    const scroller = scrollRef.current;
    if (!pane || !scroller) return;
    const vv = window.visualViewport;
    const size = () => {
      const floating = vv !== null && keyboardUp(vv, document.documentElement.clientHeight);
      pane.toggleAttribute("data-floating", floating); // 고정된 동안은 위아래 줄의 여백을 줄여 글 세 줄과 행 단추가 함께 들어가게 한다
      if (floating) {
        const box = floatingPane(vv, appBarHeight());
        Object.assign(pane.style, { position: "fixed", top: `${box.top}px`, maxHeight: `${box.maxHeight}px` });
      } else {
        pane.style.position = pane.style.top = "";
        const visible = { top: 0, height: vv ? vv.height * vv.scale : window.innerHeight };
        pane.style.maxHeight = `${paneMaxHeight(pane.getBoundingClientRect().top, visible, appBarBottom())}px`;
      }
      pane.style.setProperty("--pane-text-max", `${Math.max(THREE_LINES, scroller.clientHeight - 56)}px`);
    };
    const refit = () => {
      size();
      if (pane.contains(document.activeElement)) revealField(scroller, document.activeElement!);
    };
    const onFocus = () =>
      requestAnimationFrame(() => {
        // 누르는 중에 밀면 첫 누름이 사라진다: 글자를 치는 곳과 키보드 초점만 따라간다(bottom-notices와 같은 기준)
        if (document.activeElement?.matches(':focus-visible, input[type="date"]') && pane.contains(document.activeElement)) refit();
      });
    const observer = new ResizeObserver(size); // 위 안내가 생기거나 사라지면 윗변이 옮겨진다
    observer.observe(pane.parentElement!);
    size();
    pane.addEventListener("focusin", onFocus);
    window.addEventListener("scroll", size, { passive: true });
    window.addEventListener("resize", size);
    vv?.addEventListener("resize", refit);
    vv?.addEventListener("scroll", size);
    return () => {
      observer.disconnect();
      pane.removeEventListener("focusin", onFocus);
      window.removeEventListener("scroll", size);
      window.removeEventListener("resize", size);
      vv?.removeEventListener("resize", refit);
      vv?.removeEventListener("scroll", size);
    };
  }, [paneRef]);

  return (
    // 감싼 상자가 자리를 지킨다: 칸이 화면에 고정돼도 표가 넓어지지 않는다
    <div className="w-pane-write shrink-0 print:hidden">
      <section ref={paneRef} data-write-pane aria-label="쓰기 칸" className="group sticky top-12 flex w-pane-write flex-col rounded border border-line bg-bg">
        <h2 className="border-b border-line px-3 py-2 font-semibold group-data-floating:py-0">{row ? `${number}행` : "쓰기 칸"}</h2>
        <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3">
          {!row && <p className="text-fg-muted">행이 없습니다. 「행 추가」를 누르면 여기에서 씁니다.</p>}
          {row &&
            columns.map((column) => {
              const id = cellId(row.id, column.key);
              const label = `쓰기 칸 ${number}행 ${column.label}`;
              const value = row.cells[column.key];
              const invalid = missing.has(id);
              const text = typeof value === "string" ? value : "";
              // iPad의 날짜·고르는 칸은 표와 같이 감싼 칸이 순서에 있고 입력기는 뺀다(이슈 328)
              const wrapped = touch && (column.type === "date" || column.type === "select");
              const preset = presetProblemId(column, row.id) !== undefined;
              return (
                // key에 행을 넣어 다른 행의 입력기를 다시 쓰지 않는다: 초안과 조합 중인 글이 섞이지 않는다
                <div key={id} data-field data-row={row.id} data-key={column.key} className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="min-w-0 break-words text-head">
                      <span>{column.label}</span>
                      {column.required && <span aria-label="필수" className="ml-1 text-danger">*</span>}
                      {preset && <span className="ml-1 font-normal text-fg-muted">(선생님이 정한 문항)</span>}
                    </p>
                    {notes.has(id) && (
                      <button type="button" aria-label={`${label} 선생님 메모 읽기`} onClick={() => onOpenNote(row.id, column.key)} className="inline-flex min-h-touch min-w-touch shrink-0 items-center justify-center text-accent hover:bg-accent-soft">
                        <MessageSquareText aria-hidden className="size-4" />
                      </button>
                    )}
                  </div>
                  {column.type === "long_text" ? (
                    <>
                      {/* 초점 처리는 글 상자만 감싼다(메모 단추는 쓰기의 시작·끝이 아니다). flex는 글 상자 아래에 틈이 생기지 않게 한다 */}
                      <div
                        className="flex"
                        onFocus={() => onWriteStart(row.id, column.key)}
                        onBlur={(e) => {
                          if (document.activeElement === e.target) return; // 창을 벗어난 것은 떠난 것이 아니다
                          onWriteEnd();
                          onLeave();
                        }}
                      >
                        <SteadyTextarea
                          aria-label={label}
                          aria-invalid={invalid || undefined}
                          rows={6}
                          value={text}
                          maxLength={LIMITS.longTextLength}
                          readOnly={disabled}
                          onChange={(next) => onWrite(row.id, column.key, next === "" ? null : next)}
                          className={`max-h-[var(--pane-text-max,none)] w-full rounded border bg-bg p-3 read-only:bg-bg-subtle ${invalid ? "border-danger" : "border-line-strong"}`}
                        />
                      </div>
                      <p className="text-head font-normal text-fg-muted">
                        {text.length} / {LIMITS.longTextLength}자
                      </p>
                    </>
                  ) : (
                    <div
                      {...(wrapped ? { ...arrowKeyHandlers, "data-cell": true, role: "group", tabIndex: disabled ? undefined : 0 } : {})}
                      className="rounded border border-line"
                    >
                      <CellEditor column={column} rowId={row.id} value={value} disabled={disabled} invalid={invalid} label={label} onCellChange={onCellChange} onOpenLong={ignore} onOpenImage={onOpenImage} onOpenProblem={onOpenProblem} onLeave={onLeave} offTab={wrapped} />
                    </div>
                  )}
                </div>
              );
            })}
        </div>
        {/* 끝 행에서도 disabled로 두지 않는다: 키보드 초점이 사라진다 */}
        <div className="flex gap-2 border-t border-line p-2 group-data-floating:py-0">
          <button type="button" aria-disabled={!previous} onPointerDown={held.onPress} onClick={() => go(previous)} className={BUTTON}>
            앞 행
          </button>
          <button type="button" aria-disabled={!next} onPointerDown={held.onPress} onClick={() => go(next)} className={BUTTON}>
            다음 행
          </button>
        </div>
      </section>
    </div>
  );
}
