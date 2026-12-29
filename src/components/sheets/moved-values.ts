import type { DroppedValue } from "@/modules/sheets/client/autosave";
import type { PendingRecord } from "@/modules/sheets/client/offline-store";

// 옮기기 전 반의 보관분에서 학생이 읽을 수 있는 글을 뽑는다(이슈 232). 사진·문항(식별값)·체크는 글이 아니라 뺀다.

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON = "이전 반에서 저장하지 못함";

const readable = (value: unknown): string | null => {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value !== "" && !ID.test(value) ? value : null;
};

export function movedValues(records: PendingRecord[]): DroppedValue[] {
  const values = records.flatMap((record) => {
    const title = record.about?.title ?? "과제";
    const named = (value: DroppedValue) => ({ ...value, label: `${title} · ${value.label}`, reason: REASON });
    if (record.lost) return [named(record.lost)];
    return Object.entries(record.changes.cells).flatMap(([rowId, row]) =>
      Object.entries(row).flatMap(([key, value]) => {
        const text = readable(value);
        return text === null ? [] : [named({ rowId, key, label: record.about?.labels[key] ?? "적은 값", text, reason: REASON })];
      }),
    );
  });
  // 탭마다 행이 따로라 같은 글이 겹칠 수 있다.
  return [...new Map(values.map((value) => [JSON.stringify([value.rowId, value.key, value.label, value.text]), value])).values()];
}
