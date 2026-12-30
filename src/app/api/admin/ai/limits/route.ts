import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireOwner } from "@/modules/auth/guards";
import { getGlobalAi, parseAiLimits, setAiLimits } from "@/modules/ai/admin";
import { jsonNoStore } from "@/modules/courses/http";

// 학교 전체 AI 한도(owner만, ADR 0039): 학생당 과목마다 하루 질문 횟수와 월 예산. 본문 `{monthlyBudgetUsd, studentDailyLimit, expected}`.
export const PUT = apiRoute(async (req: Request) => {
  const { teacherId } = await requireOwner();
  await setAiLimits(teacherId, parseAiLimits(await readAuthJson(req)));
  return jsonNoStore(await getGlobalAi());
});
