import { seoulParts } from "./time";

/** 서울 기준 "YYYY-MM-DD HH:mm". iso가 잘못된 값이면 "-". 서버·브라우저에서 같은 결과를 낸다. */
export function formatSeoulDateTime(iso: string | null): string {
  if (iso === null) return "-";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "-";
  const p = seoulParts(at);
  return `${p.date} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/** "7번 홍길동". 이름이 없으면(null·빈 문자열) "7번". */
export const studentLabel = (s: { number: number; name: string | null }) => `${s.number}번${s.name ? ` ${s.name}` : ""}`;

export const courseLabel = (c: { subject: string; grade: number; classNo: number }) => `${c.subject} ${c.grade}학년 ${c.classNo}반`;

/** 파일 크기를 사람이 읽는 말로(1024 단위, 10 미만은 소수 한 자리). */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${bytes}B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)}${units[unit]}`;
}
