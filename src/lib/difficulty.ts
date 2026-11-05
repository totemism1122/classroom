import type { ProblemDifficulty } from "@/generated/prisma/enums";

// 문항 난이도(하·중·상)의 화면 표기와 순서. 서버 모듈(modules/problems/units.ts)은 db를 끌어오므로 화면은 이 파일을 쓴다.
export const DIFFICULTIES: readonly ProblemDifficulty[] = ["low", "mid", "high"];
export const DIFFICULTY_LABEL: Record<ProblemDifficulty, string> = { low: "하", mid: "중", high: "상" };

export function parseDifficultyParam(value: string | undefined): ProblemDifficulty {
  return DIFFICULTIES.find((d) => d === value) ?? "low";
}
