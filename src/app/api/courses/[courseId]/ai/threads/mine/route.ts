import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { getAiQuota } from "@/modules/ai/limits";
import { listMyThreads } from "@/modules/ai/service";
import { isAiSwitchedOn } from "@/modules/ai/state";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { bodyId } from "@/modules/courses/input";

type Context = { params: Promise<{ courseId: string }> };

// 내 질답 기록(ADR 0024 6절): 시간 밖에도 읽을 수 있다. 조회 조건은 항상 세션의 studentId와 강좌다(다른 학생의 스레드는 목록에 없다). ?problemId=로 한 문항의 것만 받는다.
// available: 이 강좌에서 AI 질문 창을 보일지(owner 스위치·강좌 설정이 켜짐). quota: 창에 보일 남은 횟수와 예산·하루 상한으로 막힌 까닭(이슈 270). 시간표와는 별개다.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const student = await requireStudent((await params).courseId);
  const problemParam = new URL(req.url).searchParams.get("problemId");
  const threads = await listMyThreads(student, problemParam === null ? null : bodyId(problemParam, "problemId"));
  const available = await isAiSwitchedOn(student.courseId);
  return jsonNoStore({ available, quota: available ? await getAiQuota(student, now()) : null, threads });
});
