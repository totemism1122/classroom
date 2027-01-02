// 답을 못 받은 점수 저장의 판정(이슈 363): 다시 읽은 엔트리가 보낸 교사 열 값·총점과 모두 같으면 저장된 것이다. 순수 함수.

import { canonical } from "./canonical";
import type { CellChange } from "./entry-changes";
import type { TeacherEntry } from "./teacher-entries";

export function teacherChangesSaved(entry: Pick<TeacherEntry, "score" | "teacher">, sent: { cells?: CellChange[]; score?: number | null }): boolean {
  // 서버는 총점을 소수 둘째 자리로 맞춘다. 교사 열의 유형(글·숫자·날짜·선택·체크)은 값을 그대로 저장하고, null은 지운다.
  const score = typeof sent.score === "number" ? Math.round(sent.score * 100) / 100 : sent.score;
  return (
    (score === undefined || score === entry.score) &&
    (sent.cells ?? []).every(({ rowId, key, value }) => canonical(entry.teacher.cells[rowId]?.[key] ?? null) === canonical(value))
  );
}
