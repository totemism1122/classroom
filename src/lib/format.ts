import { seoulParts } from "./time";

/** 서울 기준 "YYYY-MM-DD HH:mm". iso가 잘못된 값이면 "-". 서버·브라우저에서 같은 결과를 낸다. */
export function formatSeoulDateTime(iso: string | null): string {
  if (iso === null) return "-";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "-";
  const p = seoulParts(at);
  return `${p.date} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

export const courseLabel = (c: { subject: string; grade: number; classNo: number }) => `${c.subject} ${c.grade}학년 ${c.classNo}반`;
