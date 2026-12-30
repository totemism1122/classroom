import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireOwner } from "@/modules/auth/guards";
import { getGlobalAi, parseGlobalAi, setGlobalAiEnabled } from "@/modules/ai/admin";
import { jsonNoStore } from "@/modules/courses/http";

// 학교 전체 AI(owner만, ADR 0024 3·6절): 켜기·끄기 스위치와 이번 달 사용액·예산 소진 차단·남은 수업일·오늘 상한. 월 예산·학생 한도는 ai/limits가 바꾼다(ADR 0039).
export const GET = apiRoute(async () => {
  await requireOwner();
  return jsonNoStore(await getGlobalAi());
});

// 본문 `{enabled}`. 예산 소진 차단(budget_stopped_month)은 건드리지 않는다.
export const PUT = apiRoute(async (req: Request) => {
  const { teacherId } = await requireOwner();
  await setGlobalAiEnabled(teacherId, parseGlobalAi(await readAuthJson(req)).enabled);
  return jsonNoStore(await getGlobalAi());
});
