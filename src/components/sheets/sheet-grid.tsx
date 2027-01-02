"use client";

import { flexRender, getCoreRowModel, useReactTable, type CellContext, type ColumnDef } from "@tanstack/react-table";
import { MessageSquareText, Plus, Trash2 } from "lucide-react";
import { memo, useMemo, type RefObject } from "react";
import type { RowData } from "@/modules/sheets/client/changes";
import type { SheetColumn, SheetMode } from "@/modules/sheets/types";
import { CellEditor } from "./cell-editors";
import { arrowKeyHandlers, useTouchWebKit, isReturningFocus } from "./grid-arrows";

// 학생 그리드(ADR 0002 유형 그리드, 이슈 108): TanStack Table로 열·행 모델을 만들고 셀은 유형별 입력기가 그린다.
// 열 머리글은 위에, 행 번호 열은 왼쪽에 고정하고(sticky) 행은 그리드 안에서 스크롤한다. 행·터치 높이는 44px(디자인 토큰 row·touch), 머리글 글자는 head(13/600), 셀 글자는 cell(15).

export const cellId = (rowId: string, key: string) => `${rowId}|${key}`;

const DEFAULT_WIDTH = 160;
const INDEX_WIDTH = 96;
// 가변 행은 번호 옆에 44px 삭제 버튼이 들어가므로 번호 열을 넓힌다(좌우 여백 포함 44+번호+여백이 열 너비를 넘지 않게).
const INDEX_WIDTH_GROWABLE = 112;

type Props = {
  scrollRef: RefObject<HTMLDivElement | null>;
  mode: SheetMode;
  columns: SheetColumn[];
  rows: RowData[];
  growable: boolean;
  atRowLimit: boolean;
  rowLimit: number;
  disabled: boolean;
  /** 제출 검사에서 빠진 셀(cellId) */
  missing: ReadonlySet<string>;
  onCellChange: (rowId: string, key: string, value: unknown) => void;
  onOpenLong: (rowId: string, key: string) => void;
  onOpenImage: (rowId: string, key: string) => void;
  onOpenProblem: (rowId: string, key: string, kind: "pick" | "view") => void;
  /** 선생님 메모가 있는 칸(cellId → 메모 본문). 서버가 결정 D로 이미 거른 것이다 */
  notes: ReadonlyMap<string, string>;
  onOpenNote: (rowId: string, key: string) => void;
  onLeave: () => void;
  onAddRow: () => void;
  /** 「행 추가」를 누르는 순간(초점이 옮겨 가기 전) */
  onPressAddRow: () => void;
  onRemoveRow: (rowId: string) => void;
  /** 쓰기 칸이 열려 있을 때(ADR 0040 7절). 칸을 누르거나 초점이 가면 그 행이 쓰기 칸에 열린다. */
  pane?: {
    openRowId: string | null;
    onFocusRow: (rowId: string) => void;
    /** 누른 칸의 열 key. 번호 칸·메모 표시를 눌렀으면 null이다. */
    onPickCell: (rowId: string, key: string | null) => void;
  };
};

/** 눌리거나 초점을 받은 것이 든 행(data-row)과 칸의 열(data-key). 행 삭제 단추는 고르는 것이 아니다. */
function placeOf(target: EventTarget) {
  if (!(target instanceof Element)) return null;
  const cell = target.closest("td");
  const rowId = cell?.parentElement?.dataset.row;
  if (!cell || !rowId) return null;
  if (!cell.dataset.key && target.closest("button")) return null; // 번호 칸의 삭제 단추는 행을 열지 않는다
  return { rowId, key: target.closest('[data-testid="note-marker"]') ? null : (cell.dataset.key ?? null) };
}

type Meta = Pick<Props, "mode" | "disabled" | "missing" | "onCellChange" | "onOpenLong" | "onOpenImage" | "onOpenProblem" | "onLeave" | "growable" | "onRemoveRow"> & { /** 고르는 창이 저절로 열리는 WebKit인가(grid-arrows) */ touch: boolean; /** 쓰기 칸이 옆에 있다 */ inPane: boolean };

const IndexCell = memo(function IndexCell({ rowId, number, growable, disabled, onRemoveRow }: { rowId: string; number: number; growable: boolean; disabled: boolean; onRemoveRow: (rowId: string) => void }) {
  return (
    <div className="flex h-row items-center justify-between gap-1 pl-3 pr-1 text-cell text-fg-muted">
      <span>{number}</span>
      {growable && (
        <button
          type="button"
          aria-label={`${number}번째 행 삭제`}
          disabled={disabled}
          onClick={() => onRemoveRow(rowId)}
          className="inline-flex min-h-touch min-w-touch items-center justify-center rounded text-fg-muted hover:bg-accent-soft disabled:opacity-50"
        >
          <Trash2 aria-hidden className="size-4" />
        </button>
      )}
    </div>
  );
});

// 셀 렌더러는 모듈에 고정해 둔다. flexRender는 함수를 컴포넌트 타입으로 쓰므로, 열 정의 안에서 만들면 템플릿을 다시 읽을 때마다 모든 칸이 새로 마운트되어
// 쓰던 칸의 초점·한글 조합·입력 중인 초안이 사라진다(이슈 205). 열마다 다른 것은 columnDef.meta로 넘긴다.
type ColumnInfo = { column: SheetColumn };

function RowNumberCell({ row, table }: CellContext<RowData, unknown>) {
  const m = table.options.meta as Meta;
  return <IndexCell rowId={row.original.id} number={row.index + 1} growable={m.growable} disabled={m.disabled} onRemoveRow={m.onRemoveRow} />;
}

function ValueCell({ row, column, table }: CellContext<RowData, unknown>) {
  const m = table.options.meta as Meta;
  const sheet = (column.columnDef.meta as ColumnInfo).column;
  const rowId = row.original.id;
  return (
    <CellEditor
      column={sheet}
      rowId={rowId}
      value={row.original.cells[sheet.key]}
      disabled={m.disabled}
      invalid={m.missing.has(cellId(rowId, sheet.key))}
      label={`${row.index + 1}번째 행 ${sheet.label}`}
      onCellChange={m.onCellChange}
      onOpenLong={m.onOpenLong}
      onOpenImage={m.onOpenImage}
      onOpenProblem={m.onOpenProblem}
      onLeave={m.onLeave}
      offTab={m.touch}
      inPane={m.inPane}
    />
  );
}

export function SheetGrid({ scrollRef, mode, columns, rows, growable, atRowLimit, rowLimit, disabled, missing, notes, onCellChange, onOpenLong, onOpenImage, onOpenProblem, onOpenNote, onLeave, onAddRow, onPressAddRow, onRemoveRow, pane }: Props) {
  const touch = useTouchWebKit();
  const meta: Meta = { mode, disabled, missing, onCellChange, onOpenLong, onOpenImage, onOpenProblem, onLeave, growable, onRemoveRow, touch, inPane: Boolean(pane) };

  const defs = useMemo<ColumnDef<RowData>[]>(
    () => [
      { id: "__index", header: () => "번호", cell: RowNumberCell },
      ...columns.map(
        (column): ColumnDef<RowData> => ({
          id: column.key,
          meta: { column } satisfies ColumnInfo,
          header: () => (
            <>
              {column.label}
              {column.required && <span aria-label="필수" className="ml-1 text-danger">*</span>}
            </>
          ),
          cell: ValueCell,
        }),
      ),
    ],
    [columns],
  );

  // TanStack Table의 훅은 React Compiler가 메모이제이션을 건너뛴다는 경고를 낸다. 이 컴포넌트는 메모이제이션에 기대지 않고(셀은 memo된 CellEditor가 막는다) 그대로 둔다.
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({ data: rows, columns: defs, getCoreRowModel: getCoreRowModel(), getRowId: (row) => row.id, meta });
  const widths = [growable ? INDEX_WIDTH_GROWABLE : INDEX_WIDTH, ...columns.map((c) => c.width ?? DEFAULT_WIDTH)];

  return (
    <div className="flex flex-col gap-3">
      {/* isolate: 고정 머리글의 z값이 표 밖(상단의 과목 목록)을 덮지 않게 */}
      <div ref={scrollRef} data-testid="sheet-scroll" tabIndex={-1} className="isolate overflow-auto rounded border border-line bg-bg" style={{ maxHeight: "70dvh" }}>
        <table aria-label="표" className="border-collapse text-cell" style={{ width: widths.reduce((a, b) => a + b, 0), tableLayout: "fixed" }}>
          <colgroup>
            {widths.map((w, i) => (
              <col key={i} style={{ width: w }} />
            ))}
          </colgroup>
          <thead>
            {table.getHeaderGroups().map((group) => (
              <tr key={group.id}>
                {group.headers.map((header, i) => (
                  <th
                    key={header.id}
                    scope="col"
                    className={`sticky top-0 border-b border-r border-line-strong bg-bg-subtle px-3 py-2 text-left text-head ${i === 0 ? "left-0 z-30" : "z-20"}`}
                  >
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody
            {...arrowKeyHandlers}
            // iPad Safari는 누른 단추에 초점을 주지 않아 누름과 초점을 둘 다 받는다. 잠긴 입력기는 누름을 삼키므로 칸이 대신 받게 한다.
            className={pane ? "cursor-pointer [&_:disabled]:pointer-events-none" : undefined}
            onFocus={(event) => {
              arrowKeyHandlers.onFocus?.(event);
              const place = placeOf(event.target);
              // 창을 닫아 돌아온 초점은 행을 바꾸지 않는다
              if (place && !isReturningFocus()) pane?.onFocusRow(place.rowId);
            }}
            onClick={(event) => {
              const place = placeOf(event.target);
              if (place) pane?.onPickCell(place.rowId, place.key);
            }}
          >
            {table.getRowModel().rows.map((row) => (
              <tr key={row.id} data-row={row.id} className="h-row">
                {row.getVisibleCells().map((cell, i) => {
                  const bad = i > 0 && missing.has(cellId(row.id, cell.column.id));
                  const hasNote = i > 0 && notes.has(cellId(row.id, cell.column.id));
                  const type = i > 0 ? (cell.column.columnDef.meta as ColumnInfo).column.type : null;
                  const rendered = flexRender(cell.column.columnDef.cell, cell.getContext());
                  return (
                    <td
                      key={cell.id}
                      data-key={i > 0 ? cell.column.id : undefined}
                      data-missing={bad || undefined}
                      tabIndex={touch && !disabled && (type === "select" || type === "date") ? 0 : undefined}
                      className={`h-row border-b border-r border-line p-0 align-top focus-visible:-outline-offset-2 ${i === 0 ? `sticky left-0 z-10 ${pane?.openRowId === row.id ? "bg-accent-soft font-semibold" : "bg-bg-subtle"}` : bad ? "bg-bg-subtle" : "bg-bg"}`}
                    >
                      {i === 0 ? (
                        rendered
                      ) : (
                        <div className="flex">
                          <div className="min-w-0 flex-1">{rendered}</div>
                          {hasNote && (
                            <button
                              type="button"
                              aria-label={`${row.index + 1}번째 행 ${columns.find((c) => c.key === cell.column.id)?.label ?? ""} 선생님 메모 읽기`}
                              data-testid="note-marker"
                              onClick={() => onOpenNote(row.id, cell.column.id)}
                              className="inline-flex min-h-touch min-w-touch shrink-0 items-center justify-center text-accent hover:bg-accent-soft"
                            >
                              <MessageSquareText aria-hidden className="size-4" />
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {growable && (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onPointerDown={onPressAddRow}
            onClick={onAddRow}
            disabled={disabled || atRowLimit}
            className="inline-flex min-h-touch items-center justify-center gap-2 rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft disabled:cursor-not-allowed disabled:text-fg-muted"
          >
            <Plus aria-hidden className="size-4" />행 추가
          </button>
          <p className="text-head font-normal text-fg-muted">{atRowLimit ? `행은 ${rowLimit}개까지 쓸 수 있습니다.` : `행은 ${rowLimit}개까지 쓸 수 있습니다. (지금 ${rows.length}개)`}</p>
        </div>
      )}
    </div>
  );
}
