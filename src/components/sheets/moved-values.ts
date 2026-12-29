import type { DroppedValue } from "@/modules/sheets/client/autosave";
import type { PendingRecord } from "@/modules/sheets/client/offline-store";
import { expiryText } from "./dropped-values";

// 옮기기 전 반의 보관분에서 학생이 읽을 수 있는 글을 뽑는다(이슈 232). 사진·문항(식별값)·체크는 글이 아니라 뺀다.

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON = "이전 반, 저장 확인 못 함";

export const MOVED_CLOSE_CONFIRM = "닫으면 여기 있는 글이 지워지고 되돌릴 수 없습니다. 여기 보이지 않는 사진·체크 표시도 함께 지워집니다. 닫으면 원래 반으로 돌아가도 보낼 수 없습니다. 닫을까요?";

/** 글이 아니라서 보여 주지 않는 값(사진·체크 표시·고른 문항)이 있다 */
const hasHidden = (record: PendingRecord) => Object.values(record.changes.cells).some((row) => Object.values(row).some((value) => value !== null && value !== "" && readable(value) === null));

/** 옛 반 상자에 보일 것. shown은 「닫기」가 지우는 행이다. */
export function movedNotice(records: PendingRecord[]) {
  const shown = records.filter((record) => hasHidden(record) || movedValues([record]).length > 0);
  const hidden = shown.some(hasHidden);
  const values = movedValues(shown);
  const written = () => ["이전에 듣던 반에 쓴 글입니다. 저장됐는지 확인하지 못한 글입니다.", hidden ? "사진, 체크 표시, 고른 문항은 여기 보이지 않습니다." : null, expiryText(Math.min(...shown.map((r) => r.updatedAt)))].filter(Boolean).join(" ");
  // 보일 글이 없으면 복사할 것도 없다.
  const message = values.length > 0 ? written() : "이전 반에서 넣은 사진, 체크 표시, 고른 문항이 저장됐는지 확인하지 못했습니다. 선생님께 말하세요.";
  return { shown, values, hidden, message };
}

const readable = (value: unknown): string | null => {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value !== "" && !ID.test(value) ? value : null;
};

export function movedValues(records: PendingRecord[]): DroppedValue[] {
  const found = records.flatMap((record) => {
    const title = record.about?.title ?? "과제";
    const named = (value: DroppedValue, number?: number) => ({ title, number, value: { ...value, reason: REASON } });
    if (record.lost) return [named(record.lost)];
    return Object.entries(record.changes.cells).flatMap(([rowId, row]) =>
      Object.entries(row).flatMap(([key, value]) => {
        const text = readable(value);
        return text === null ? [] : [named({ rowId, key, label: record.about?.labels[key] ?? "적은 값", text, reason: REASON }, record.rowNumbers?.[rowId])];
      }),
    );
  });
  // 탭마다 행이 따로라 같은 글이 겹칠 수 있다.
  const unique = [...new Map(found.map((f) => [JSON.stringify([f.value.rowId, f.value.key, f.title, f.value.label, f.value.text]), f])).values()];
  // 같은 열의 글이 여러 행이면 행 번호로 가른다.
  return unique.map(({ title, number, value }) => {
    const rows = new Set(unique.filter((f) => f.title === title && f.value.label === value.label).map((f) => f.value.rowId));
    return { ...value, label: [title, rows.size > 1 && number ? `${number}번째 행 ${value.label}` : value.label].join(" · ") };
  });
}
