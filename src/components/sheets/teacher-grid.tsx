"use client";

import { MathLine } from "@/components/ai/math-text";
import { Camera, Check, MessageSquarePlus, MessageSquareText } from "lucide-react";
import type { TeacherProblemRefView } from "@/modules/sheets/problem-cells";
import type { SheetColumn } from "@/modules/sheets/types";
import { CellEditor } from "./cell-editors";
import { cellId } from "./sheet-grid";

// 교사 열람 그리드(이슈 111, ADR 0022 2절 '이슈 111' 판단): 학생이 쓴 열은 읽기 전용으로 보이고 칸마다 메모 단추가 붙으며,
// teacherOnly 열은 학생 그리드와 같은 입력기(CellEditor)로 쓴다(저장은 부른 쪽의 '저장' 버튼). 행·터치 높이는 44px(디자인 토큰 row·touch).

const DEFAULT_WIDTH = 160;
const INDEX_WIDTH = 96;
const NOTE_WIDTH = 44;

export type TeacherGridRow = { id: string; /** 화면의 번호 칸 */ number: string; /** 학생이 지운 행 */ removed: boolean; /** 서버에 남은 것이 없는 지운 행(저장 전 편집만 보인다): 메모를 달 수 없다 */ gone?: boolean; cells: Record<string, unknown> };

type Props = {
  /** 숨기지 않은 열(학생 열과 teacherOnly 열, 템플릿 순서) */
  columns: SheetColumn[];
  rows: TeacherGridRow[];
  /** teacherOnly 열의 지금 값(저장 전 편집 포함) */
  teacherValue: (rowId: string, key: string) => unknown;
  /** 메모가 있는 칸(cellId → 본문) */
  notes: ReadonlyMap<string, string>;
  /** 서버가 값을 거부한 칸(cellId). 고치면 강조가 풀린다 */
  rejected: ReadonlySet<string>;
  /** teacherOnly 열을 쓸 수 없다(읽기 전용 학년도·저장 중) */
  disabled: boolean;
  /** 메모를 열 수 없다(저장 중이거나 다른 학생으로 넘어가는 중: 쓰던 메모가 사라진다) */
  notesLocked: boolean;
  onTeacherChange: (rowId: string, key: string, value: unknown) => void;
  onOpenLong: (rowId: string, key: string) => void;
  onOpenImage: (rowId: string, key: string) => void;
  onOpenNote: (rowId: string, key: string) => void;
};

const noop = () => {};
const CELL = "flex h-row min-w-0 items-center px-3 text-cell";

/** 학생 셀의 읽기 표시. */
function StudentValue({ column, value, label, onOpenLong, onOpenImage }: { column: SheetColumn; value: unknown; label: string; onOpenLong: () => void; onOpenImage: () => void }) {
  const empty = <span className="text-fg-muted">-</span>;
  switch (column.type) {
    case "long_text": {
      const text = typeof value === "string" ? value : "";
      return (
        <button type="button" aria-label={`${label} (긴 글 읽기)`} disabled={text === ""} onClick={onOpenLong} className={`${CELL} w-full text-left hover:bg-accent-soft disabled:hover:bg-transparent`}>
          <span className="block min-w-0 truncate">{text === "" ? empty : text.replace(/\s+/g, " ")}</span>
        </button>
      );
    }
    case "image": {
      const count = Array.isArray(value) ? value.length : 0;
      return (
        <button type="button" aria-label={`${label} (사진 보기)`} onClick={onOpenImage} className={`${CELL} w-full gap-2 text-left hover:bg-accent-soft`}>
          <Camera aria-hidden className="size-4 shrink-0 text-fg-muted" />
          <span className="block min-w-0 truncate">{count > 0 ? `사진 ${count}장` : "사진 보기"}</span>
        </button>
      );
    }
    case "problem_ref": {
      const ref = typeof value === "object" && value !== null ? (value as Partial<TeacherProblemRefView>) : null;
      if (!ref?.id) return <div className={CELL}>{empty}</div>;
      const prefix = ref.state === "hidden" ? "(비공개 문항) " : ref.state === "deleted" ? "(삭제된 문항) " : "";
      return (
        <div className={CELL} title={`${prefix}${ref.summary ?? ""}`}>
          <span className="block max-h-row min-w-0 truncate has-[.katex]:text-clip">
            {prefix}
            <MathLine text={ref.summary ?? "연습문제"} />
          </span>
        </div>
      );
    }
    case "checkbox":
      return (
        <div className={CELL}>
          {value === true ? (
            <span className="inline-flex items-center gap-1">
              <Check aria-hidden className="size-4" />
              체크
            </span>
          ) : (
            empty
          )}
        </div>
      );
    default: {
      const text = value === undefined || value === null || value === "" ? "" : String(value);
      return (
        <div className={CELL} title={text}>
          <span className="block min-w-0 truncate">{text === "" ? empty : text}</span>
        </div>
      );
    }
  }
}

export function TeacherGrid({ columns, rows, teacherValue, notes, rejected, disabled, notesLocked, onTeacherChange, onOpenLong, onOpenImage, onOpenNote }: Props) {
  const widthOf = (c: SheetColumn) => (c.width ?? DEFAULT_WIDTH) + (c.teacherOnly ? 0 : NOTE_WIDTH);
  const total = INDEX_WIDTH + columns.reduce((sum, c) => sum + widthOf(c), 0);
  return (
    // isolate: 고정 머리글의 z값이 표 밖(머리글의 알림 목록)을 덮지 않게
    <div data-testid="teacher-scroll" tabIndex={-1} className="isolate overflow-auto rounded border border-line bg-bg" style={{ maxHeight: "70dvh" }}>
      <table aria-label="학생이 쓴 표" className="border-collapse text-cell" style={{ width: total, tableLayout: "fixed" }}>
        <colgroup>
          <col style={{ width: INDEX_WIDTH }} />
          {columns.map((c) => (
            <col key={c.key} style={{ width: widthOf(c) }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th scope="col" className="sticky left-0 top-0 z-30 border-b border-r border-line-strong bg-bg-subtle px-3 py-2 text-left text-head">
              번호
            </th>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={`sticky top-0 z-20 border-b border-r border-line-strong px-3 py-2 text-left text-head ${c.teacherOnly ? "bg-accent-soft" : "bg-bg-subtle"}`}>
                {c.label}
                {c.teacherOnly && <span className="ml-1 font-normal text-fg-muted">(교사 전용)</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="h-row" data-testid="teacher-row" data-removed={row.removed || undefined}>
              <th scope="row" className="sticky left-0 z-10 h-row border-b border-r border-line bg-bg-subtle px-3 text-left text-cell font-normal text-fg-muted">
                {row.number}
              </th>
              {columns.map((c) => {
                const label = `${row.number}${row.removed ? "" : "번째 행"} ${c.label}`;
                if (c.teacherOnly) {
                  return (
                    <td key={c.key} className="h-row border-b border-r border-line bg-accent-soft p-0 align-top">
                      <CellEditor
                        column={c}
                        rowId={row.id}
                        value={teacherValue(row.id, c.key)}
                        disabled={disabled}
                        invalid={rejected.has(cellId(row.id, c.key))}
                        label={label}
                        onCellChange={onTeacherChange}
                        onOpenLong={onOpenLong}
                        onOpenImage={noop}
                        onOpenProblem={noop}
                        onLeave={noop}
                      />
                    </td>
                  );
                }
                const body = notes.get(cellId(row.id, c.key));
                return (
                  <td key={c.key} className="h-row border-b border-r border-line bg-bg p-0 align-top">
                    <div className="flex">
                      <div className="min-w-0 flex-1">
                        <StudentValue column={c} value={row.cells[c.key]} label={label} onOpenLong={() => onOpenLong(row.id, c.key)} onOpenImage={() => onOpenImage(row.id, c.key)} />
                      </div>
                      <button
                        type="button"
                        aria-label={`${label} 메모 ${body !== undefined ? "보기·고치기" : "달기"}`}
                        data-testid={body !== undefined ? "note-marker" : "note-add"}
                        disabled={notesLocked || row.gone}
                        onClick={() => onOpenNote(row.id, c.key)}
                        className={`inline-flex min-h-touch min-w-touch shrink-0 items-center justify-center hover:bg-accent-soft ${body !== undefined ? "text-accent" : "text-fg-muted"}`}
                      >
                        {body !== undefined ? <MessageSquareText aria-hidden className="size-4" /> : <MessageSquarePlus aria-hidden className="size-4" />}
                      </button>
                    </div>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
