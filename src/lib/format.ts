import { seoulParts } from "./time";

/** 서울 기준 "YYYY-MM-DD HH:mm". iso가 잘못된 값이면 "-". 서버·브라우저에서 같은 결과를 낸다. */
export function formatSeoulDateTime(iso: string | null): string {
  if (iso === null) return "-";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "-";
  const p = seoulParts(at);
  return `${p.date} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/** 과제 마감의 한국 시각 "4월 12일 10:00". */
export function formatDeadline(iso: string): string {
  const p = seoulParts(new Date(iso));
  const [, month, day] = p.date.split("-").map(Number);
  return `${month}월 ${day}일 ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/** 남은 시간 "2일 3시간", "3시간 5분", "4분 9초". */
export function formatRemaining(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const [d, h, m] = [Math.floor(seconds / 86_400), Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60];
  if (d > 0) return `${d}일 ${h}시간`;
  if (h > 0) return `${h}시간 ${m}분`;
  return m > 0 ? `${m}분 ${seconds % 60}초` : `${seconds}초`;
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
