// 교사 화면의 점수·숫자 칸(채점, 집계 보기): 쓰는 동안에는 친 글자를 그대로 두고 저장·비교할 때만 여기서 수로 바꾼다
// (바로 바꿔 다시 보이면 "1.0"이 "1"이 되어 "1.05"를 칠 수 없다, 이슈 359). 순수 함수.

import { validateCellValue } from "./cells";
import { LIMITS, type SheetColumn } from "./types";

export const numberText = (value: number | null) => (value === null ? "" : String(value));

export const SCORE_TEXT_MESSAGE = `총점은 0 이상 ${LIMITS.scoreMax} 이하, 소수 둘째 자리까지의 숫자여야 합니다.`;

/** 총점 입력의 값: ""는 지움(null), 잘못된 값은 undefined. */
export function parseScoreText(text: string): number | null | undefined {
  if (text.trim() === "") return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || n > LIMITS.scoreMax || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return undefined;
  return n;
}

/** 숫자 열의 입력값: ""는 지움(null), 그 밖은 서버와 같은 validateCellValue의 결과. */
export const parseNumberText = (column: SheetColumn, text: string) => validateCellValue(column, text.trim() === "" ? null : Number(text));
