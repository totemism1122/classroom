"use client";

import { Camera, Eye } from "lucide-react";
import { memo, useCallback, useState } from "react";
import { MathLine } from "@/components/ai/math-text";
import { presetProblemId, validateCellValue } from "@/modules/sheets/cells";
import type { ProblemRefView } from "@/modules/sheets/problem-cells";
import { LIMITS, type SheetColumn } from "@/modules/sheets/types";

// 학생 그리드의 유형별 입력기(ADR 0022 결정 L: teacherOnly 열은 학생 화면에 없다).
// 입력창 글자는 전역 규칙(globals.css)의 16px이다: 16px 미만이면 iPad Safari가 초점이 갈 때 화면을 확대한다. 읽기 전용 글은 셀 글자(15px)다.
// 값의 형식 검사는 서버와 같은 validateCellValue를 쓴다. 통과하지 못한 값은 보내지 않고 셀에 이유를 보인다.

export type EditorProps = {
  column: SheetColumn;
  value: unknown;
  /** 입력할 수 없다(제출·채점됨, 읽기 전용, 하이드레이션 전) */
  disabled: boolean;
  invalid: boolean;
  /** 접근성 이름: "3번째 행 풀이" */
  label: string;
  onChange: (value: unknown) => void;
  /** 셀을 떠났다(자동 저장을 기다리지 않고 저장한다) */
  onLeave: () => void;
  /** 날짜·고르는 입력기를 Tab 순서에서 뺀다(iPad의 학생 표: 대신 칸이 순서에 있다, grid-arrows) */
  offTab?: boolean;
  /** 쓰기 칸이 옆에 있는 표: 긴 글 단추는 창이 아니라 쓰기 칸을 연다 */
  inPane?: boolean;
};

const FIELD = "h-row w-full min-w-0 bg-transparent px-3 disabled:text-fg-muted";
const INVALID = "outline outline-2 -outline-offset-2 outline-danger";

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

function TextEditor({ value, disabled, invalid, label, onChange, onLeave }: EditorProps) {
  return (
    <input
      type="text"
      aria-label={label}
      aria-invalid={invalid || undefined}
      value={asText(value)}
      maxLength={LIMITS.textLength}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
      onBlur={onLeave}
      className={`${FIELD} ${invalid ? INVALID : ""}`}
    />
  );
}

/**
 * 숫자·날짜처럼 입력 도중의 문자열이 값이 아닐 수 있는 입력기: 초안을 따로 두고 값이 되는 것만 올린다. 값이 될 수 없는 채로 칸을 떠나면 되돌리고 그 이유를 남긴다.
 * 오류는 저장해 두지 않고 그릴 때마다 지금의 열 규칙으로 다시 구한다: 쓰는 중에 템플릿이 바뀌어도 칸은 그대로 남기 때문이다(이슈 205).
 */
function useDraft(value: unknown, show: (v: unknown) => string, problemOf: (draft: string) => string | null) {
  const [draft, setDraft] = useState<string | null>(null);
  const [reverted, setReverted] = useState<{ message: string; shown: string } | null>(null);
  if (reverted && reverted.shown !== show(value)) setReverted(null); // 다른 곳(쓰기 칸·표)에서 값을 고쳤다
  const error = draft === null ? null : problemOf(draft);
  return {
    text: draft ?? show(value),
    error,
    reverted: reverted?.message,
    set: (text: string) => {
      setDraft(text);
      setReverted(null);
    },
    reset: () => {
      if (error) setReverted({ message: `${error} 이전 값으로 되돌렸습니다.`, shown: show(value) });
      setDraft(null);
    },
  };
}

/** 지금 규칙에는 맞지만 셀 값이 아닌 초안(보내지 않았거나 서버 값으로 바뀐 것)에 붙는 안내. */
const NOT_SAVED = "저장되지 않았습니다.";

/** 초안이 셀 값으로 남아 있지 않은 이유(없으면 null). 빈 칸은 지움이라 보이지 않는다. */
function draftProblem(column: SheetColumn, typed: unknown, value: unknown): string | null {
  const checked = validateCellValue(column, typed);
  if (!checked.ok) return checked.message;
  return typed === value ? null : NOT_SAVED;
}

function NumberEditor({ column, value, disabled, invalid, label, onChange, onLeave }: EditorProps & { column: Extract<SheetColumn, { type: "number" }> }) {
  const draft = useDraft(
    value,
    (v) => (typeof v === "number" ? String(v) : ""),
    (text) => {
      if (text.trim() === "") return null;
      const n = Number(text);
      if (!Number.isFinite(n)) return /^[-+.\d]*$/.test(text.trim()) ? null : "숫자만 입력할 수 있습니다."; // 입력 도중("-", "1.")은 말없이 기다린다
      return draftProblem(column, n, value);
    },
  );
  const range = column.min !== undefined || column.max !== undefined ? `${column.min ?? ""}~${column.max ?? ""}` : null;
  return (
    <>
      <input
        type="text"
        inputMode="decimal"
        aria-label={label}
        aria-invalid={invalid || draft.error !== null || undefined}
        title={range ? `범위 ${range}` : undefined}
        value={draft.text}
        disabled={disabled}
        onChange={(e) => {
          const text = e.target.value;
          draft.set(text);
          if (text.trim() === "") return onChange(null);
          const n = Number(text);
          if (Number.isFinite(n) && validateCellValue(column, n).ok) onChange(n);
        }}
        onBlur={() => {
          draft.reset();
          onLeave();
        }}
        className={`${FIELD} ${invalid || draft.error ? INVALID : ""}`}
      />
      {(draft.error ?? draft.reverted) && <span role="alert" className="block px-3 pb-1 text-head font-normal text-danger">{draft.error ?? draft.reverted}</span>}
    </>
  );
}

function DateEditor({ column, value, disabled, invalid, label, onChange, onLeave, offTab }: EditorProps) {
  const draft = useDraft(value, asText, (text) => (text === "" ? null : draftProblem(column, text, value)));
  return (
    <>
      <input
        type="date"
        tabIndex={offTab ? -1 : undefined}
        aria-label={label}
        aria-invalid={invalid || draft.error !== null || undefined}
        min={`${LIMITS.dateYear.min}-01-01`}
        max={`${LIMITS.dateYear.max}-12-31`}
        value={draft.text}
        disabled={disabled}
        onChange={(e) => {
          const text = e.target.value;
          draft.set(text);
          if (text === "") return onChange(null);
          if (validateCellValue(column, text).ok) onChange(text);
        }}
        onBlur={() => {
          draft.reset();
          onLeave();
        }}
        // iPad의 날짜 칸은 기본 모양일 때 칸보다 넓게 그려져 초점 테두리가 옆 칸으로 삐져나간다(이슈 328).
        className={`${FIELD} supports-[-webkit-touch-callout:none]:appearance-none ${invalid || draft.error ? INVALID : ""}`}
      />
      {(draft.error ?? draft.reverted) && <span role="alert" className="block px-3 pb-1 text-head font-normal text-danger">{draft.error ?? draft.reverted}</span>}
    </>
  );
}

function SelectEditor({ column, value, disabled, invalid, label, onChange, onLeave, offTab }: EditorProps & { column: Extract<SheetColumn, { type: "select" }> }) {
  const current = asText(value);
  const removed = current !== "" && !column.options.includes(current); // 교사가 지운 선택지의 기존 값은 그대로 보인다
  return (
    <select
      tabIndex={offTab ? -1 : undefined}
      aria-label={label}
      aria-invalid={invalid || undefined}
      value={current}
      disabled={disabled}
      onChange={(e) => {
        onChange(e.target.value === "" ? null : e.target.value);
        onLeave(); // 목록에서 고르면 그 자리에서 끝난 것이다
      }}
      className={`h-touch ${FIELD} ${invalid ? INVALID : ""}`}
    >
      <option value="">선택</option>
      {removed && <option value={current}>{current}</option>}
      {column.options.map((option) => (
        <option key={option} value={option}>
          {option}
        </option>
      ))}
    </select>
  );
}

function CheckboxEditor({ value, disabled, invalid, label, onChange, onLeave }: EditorProps) {
  return (
    <label className={`flex h-row w-full items-center justify-center ${invalid ? INVALID : ""}`}>
      <input
        type="checkbox"
        aria-label={label}
        aria-invalid={invalid || undefined}
        checked={value === true}
        disabled={disabled}
        onChange={(e) => {
          onChange(e.target.checked ? true : null);
          onLeave();
        }}
        className="size-6 accent-accent"
      />
    </label>
  );
}

function LongTextButton({ value, disabled, invalid, label, inPane, onOpen }: Pick<EditorProps, "value" | "disabled" | "invalid" | "label" | "inPane"> & { onOpen: () => void }) {
  const text = asText(value);
  return (
    <button
      type="button"
      aria-label={`${label} (${inPane ? "쓰기 칸에서 열기" : "긴 글 편집창 열기"})`}
      data-invalid={invalid || undefined}
      disabled={disabled}
      onClick={onOpen}
      className={`flex h-row w-full min-w-0 items-center px-3 text-left text-cell hover:bg-accent-soft disabled:text-fg-muted ${invalid ? INVALID : ""}`}
    >
      <span className={`block min-w-0 truncate ${text === "" ? "text-fg-muted" : ""}`}>{text === "" ? "눌러서 쓰기" : text.replace(/\s+/g, " ")}</span>
    </button>
  );
}

/** 사진 칸: 장수를 보이고 누르면 사진 창(올리기·미리보기·삭제)을 연다. 제출 뒤·읽기 전용에서도 열어 볼 수 있다(창이 보기만 하게 한다). */
function ImageButton({ value, invalid, label, onOpen }: Pick<EditorProps, "value" | "invalid" | "label"> & { onOpen: () => void }) {
  const count = Array.isArray(value) ? value.length : 0;
  return (
    <button
      type="button"
      aria-label={`${label} (사진 창 열기), ${count > 0 ? `사진 ${count}장` : "사진 없음"}`}
      data-invalid={invalid || undefined}
      onClick={onOpen}
      className={`flex h-row w-full min-w-0 items-center gap-2 px-3 text-left text-cell hover:bg-accent-soft ${invalid ? INVALID : ""}`}
    >
      <Camera aria-hidden className="size-4 shrink-0 text-fg-muted" />
      <span className={`block min-w-0 truncate ${count === 0 ? "text-fg-muted" : ""}`}>{count > 0 ? `사진 ${count}장` : "사진 올리기"}</span>
    </button>
  );
}

/**
 * 칸에 보일 글(이슈 110, ADR 0022 2절): 공개 문항은 서버가 채운 요약, 비공개·삭제된 문항은 요약을 숨기고 그렇게 알린다.
 * 상태가 없는 값은 방금 고르고 아직 서버가 확인하지 않은 것이다(요약은 저장되면 보인다).
 */
function problemRefText(value: unknown): { text: string; muted: boolean; expandable: boolean } {
  const ref = typeof value === "object" && value !== null ? (value as Partial<ProblemRefView>) : null;
  if (!ref?.id) return { text: "문항 고르기", muted: true, expandable: false };
  if (ref.state === "hidden") return { text: "비공개 문항", muted: true, expandable: false };
  if (ref.state === "deleted") return { text: "삭제된 문항", muted: true, expandable: false };
  if (ref.state === "open") return { text: ref.summary ?? "연습문제", muted: false, expandable: ref.unitId !== undefined && ref.difficulty !== undefined };
  return { text: "문항 선택함 (저장되면 요약이 보입니다)", muted: true, expandable: false };
}

/**
 * 연습문제 칸: 누르면 문항 고르기 창(제출·채점 뒤·읽기 전용에서는 못 고른다), 공개 문항이면 옆의 버튼으로 본문을 펼쳐 본다(잠긴 뒤에도 된다).
 * 교사가 문항을 지정한 칸(`preset`, 사용자 결정 T)은 학생이 바꿀 수 없어 고르기 버튼 없이 글자만 보이고 펼쳐 보기만 된다.
 */
function ProblemRefCell({ value, disabled, invalid, label, preset, onPick, onExpand }: Pick<EditorProps, "value" | "disabled" | "invalid" | "label"> & { preset: boolean; onPick: () => void; onExpand: () => void }) {
  const { text, muted, expandable } = problemRefText(value);
  return (
    <div className={`flex h-row w-full min-w-0 items-center ${invalid ? INVALID : ""}`}>
      {preset ? (
        <span data-preset="true" className="flex h-row min-w-0 flex-1 items-center px-3 text-left text-cell">
          <span className="sr-only">{label} 선생님이 정한 문항: {text}</span>
          <span aria-hidden className={`block max-h-row min-w-0 truncate has-[.katex]:text-clip ${muted ? "text-fg-muted" : ""}`}>
            <MathLine text={text} />
          </span>
        </span>
      ) : (
        <button
          type="button"
          aria-label={`${label} (문항 고르기 창 열기), ${text}`}
          data-invalid={invalid || undefined}
          disabled={disabled}
          onClick={onPick}
          className="flex h-row min-w-0 flex-1 items-center px-3 text-left text-cell hover:bg-accent-soft disabled:hover:bg-transparent"
        >
          <span className={`block max-h-row min-w-0 truncate has-[.katex]:text-clip ${muted ? "text-fg-muted" : ""}`}>
            <MathLine text={text} />
          </span>
        </button>
      )}
      {expandable && (
        <button type="button" aria-label={`${label} 펼쳐 보기`} onClick={onExpand} className="inline-flex min-h-touch min-w-touch items-center justify-center text-fg-muted hover:bg-accent-soft">
          <Eye aria-hidden className="size-4" />
        </button>
      )}
    </div>
  );
}

type CellEditorProps = Omit<EditorProps, "onChange"> & {
  rowId: string;
  /** 모든 셀이 함께 쓰는 처리기(안정된 함수여야 입력한 셀만 다시 그려진다) */
  onCellChange: (rowId: string, key: string, value: unknown) => void;
  onOpenLong: (rowId: string, key: string) => void;
  onOpenImage: (rowId: string, key: string) => void;
  onOpenProblem: (rowId: string, key: string, kind: "pick" | "view") => void;
  offTab?: boolean;
};

export const CellEditor = memo(function CellEditor(props: CellEditorProps) {
  const { column, rowId, onCellChange, onOpenLong, onOpenImage, onOpenProblem } = props;
  const onChange = useCallback((value: unknown) => onCellChange(rowId, column.key, value), [onCellChange, rowId, column.key]);
  const editor: EditorProps = { column, value: props.value, disabled: props.disabled, invalid: props.invalid, label: props.label, onChange, onLeave: props.onLeave, offTab: props.offTab };
  switch (column.type) {
    case "text":
      return <TextEditor {...editor} />;
    case "long_text":
      return <LongTextButton value={props.value} disabled={props.disabled} invalid={props.invalid} label={props.label} inPane={props.inPane} onOpen={() => onOpenLong(rowId, column.key)} />;
    case "number":
      return <NumberEditor {...editor} column={column} />;
    case "date":
      return <DateEditor {...editor} />;
    case "select":
      return <SelectEditor {...editor} column={column} />;
    case "checkbox":
      return <CheckboxEditor {...editor} />;
    case "image":
      return <ImageButton value={props.value} invalid={props.invalid} label={props.label} onOpen={() => onOpenImage(rowId, column.key)} />;
    case "problem_ref":
      return <ProblemRefCell value={props.value} disabled={props.disabled} invalid={props.invalid} label={props.label} preset={presetProblemId(column, rowId) !== undefined} onPick={() => onOpenProblem(rowId, column.key, "pick")} onExpand={() => onOpenProblem(rowId, column.key, "view")} />;
  }
});
