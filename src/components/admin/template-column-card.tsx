import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { COLUMN_TYPES, LIMITS, type ColumnType, type SheetMode } from "@/modules/sheets/types";
import type { ColumnDraft } from "@/modules/sheets/draft";
import { BTN, INPUT, LABEL, SELECT } from "./ui";

// 템플릿 편집기의 열 한 칸. 오류는 그 열 안에 바로 보인다(parseTemplateSchema를 브라우저에서도 돌린 결과).

export const TYPE_LABELS: Record<ColumnType, string> = {
  text: "한 줄 글",
  long_text: "긴 글",
  number: "숫자",
  date: "날짜",
  select: "선택",
  checkbox: "체크",
  image: "사진",
  problem_ref: "연습문제 고르기",
};

type Props = {
  index: number;
  count: number;
  column: ColumnDraft;
  mode: SheetMode;
  /** 학생 기록이 있어 저장된 열의 유형·교사 전용 여부를 바꿀 수 없다 */
  locked: boolean;
  disabled: boolean;
  errors: string[];
  onChange: (patch: Partial<ColumnDraft>) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
};

export function TemplateColumnCard({ index, count, column, mode, locked, disabled, errors, onChange, onMove, onRemove }: Props) {
  const name = column.label.trim() || `${index + 1}번째 열`;
  const fixedByEntries = locked && column.saved;
  const id = (field: string) => `col-${column.key}-${field}`;

  return (
    <li data-testid="column-card" className={`rounded border p-4 ${errors.length > 0 ? "border-danger" : "border-line"} bg-bg`}>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex min-w-48 flex-1 flex-col gap-1">
          <span className={LABEL}>열 이름</span>
          <input id={id("label")} aria-label={`${index + 1}번째 열 이름`} value={column.label} disabled={disabled} maxLength={LIMITS.labelLength} onChange={(e) => onChange({ label: e.target.value })} className={INPUT} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={LABEL}>유형</span>
          <select aria-label={`${name} 유형`} value={column.type} disabled={disabled || fixedByEntries} onChange={(e) => onChange({ type: e.target.value as ColumnType })} className={SELECT}>
            {COLUMN_TYPES.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex w-28 flex-col gap-1">
          <span className={LABEL}>너비(px)</span>
          <input aria-label={`${name} 너비`} inputMode="numeric" placeholder="자동" value={column.width} disabled={disabled} onChange={(e) => onChange({ width: e.target.value })} className={INPUT} />
        </label>
        <div className="flex gap-2">
          <button type="button" disabled={disabled || index === 0} onClick={() => onMove(-1)} className={BTN} aria-label={`${name} 위로`}>
            <ArrowUp aria-hidden className="size-5" />
          </button>
          <button type="button" disabled={disabled || index === count - 1} onClick={() => onMove(1)} className={BTN} aria-label={`${name} 아래로`}>
            <ArrowDown aria-hidden className="size-5" />
          </button>
          <button type="button" disabled={disabled} onClick={onRemove} className={BTN} aria-label={`${name} 삭제`}>
            <Trash2 aria-hidden className="size-5" />
            삭제
          </button>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
        <label className="inline-flex min-h-touch items-center gap-2">
          <input type="checkbox" aria-label={`${name} 필수`} checked={column.required && !column.teacherOnly && mode !== "portfolio"} disabled={disabled || column.teacherOnly || mode === "portfolio"} onChange={(e) => onChange({ required: e.target.checked })} className="size-5" />
          필수(제출 때 검사)
        </label>
        <label className="inline-flex min-h-touch items-center gap-2">
          <input type="checkbox" aria-label={`${name} 교사 전용`} checked={column.teacherOnly} disabled={disabled || fixedByEntries} onChange={(e) => onChange({ teacherOnly: e.target.checked })} className="size-5" />
          교사 전용(교사만 씀)
        </label>
      </div>

      {column.type === "select" && (
        <label className="mt-2 flex flex-col gap-1">
          <span className={LABEL}>선택지(한 줄에 하나)</span>
          <textarea aria-label={`${name} 선택지`} rows={3} value={column.options} disabled={disabled} onChange={(e) => onChange({ options: e.target.value })} className={`${INPUT} py-2`} />
        </label>
      )}
      {column.type === "number" && (
        <div className="mt-2 flex flex-wrap gap-3">
          <label className="flex w-32 flex-col gap-1">
            <span className={LABEL}>최솟값</span>
            <input aria-label={`${name} 최솟값`} inputMode="decimal" value={column.min} disabled={disabled} onChange={(e) => onChange({ min: e.target.value })} className={INPUT} />
          </label>
          <label className="flex w-32 flex-col gap-1">
            <span className={LABEL}>최댓값</span>
            <input aria-label={`${name} 최댓값`} inputMode="decimal" value={column.max} disabled={disabled} onChange={(e) => onChange({ max: e.target.value })} className={INPUT} />
          </label>
        </div>
      )}
      {column.type === "image" && (
        <label className="mt-2 flex w-40 flex-col gap-1">
          <span className={LABEL}>사진 최대 장수</span>
          <input aria-label={`${name} 사진 최대 장수`} inputMode="numeric" placeholder="1" value={column.maxCount} disabled={disabled} onChange={(e) => onChange({ maxCount: e.target.value })} className={INPUT} />
        </label>
      )}

      {fixedByEntries && <p className="mt-2 text-head font-normal text-fg-muted">학생 기록이 있어 유형과 교사 전용 여부는 바꿀 수 없습니다. 바꾸려면 새 열을 만들고 이 열은 삭제하세요(삭제한 열의 기록은 숨김으로 보존됩니다).</p>}
      {errors.length > 0 && (
        <ul role="alert" data-testid="column-errors" className="mt-2 list-disc pl-5 text-danger">
          {errors.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}
    </li>
  );
}
