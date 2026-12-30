import { HttpError, apiRoute } from "@/lib/errors";
import { isAssessmentSession, isOpen } from "@/modules/access";
import { AI_ASSESSMENT_BLOCK_MESSAGE, AI_BODY_MAX_BYTES } from "@/modules/ai/constants";
import { prepareAsk, parseAskInput, type AskEvent } from "@/modules/ai/service";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireStudent } from "@/modules/auth/guards";
import { linkedMembers } from "@/modules/auth/linked";
import { now } from "@/lib/time";

type Context = { params: Promise<{ courseId: string }> };

// AI 질문(SSE, ADR 0024 6절): 가드 → isOpen(423, 이슈 144의 정적 시험이 요구하는 위치) → 수행평가(묶인 과목 포함) 진행 중 423(이슈 193·298, 이미 시작한 답은 끊지 않는다) → 같은 출처·형식 → 소유자 조건 → AI 켜짐 → 한도 → Haiku 스트리밍 → 기록(service.ts).
// 검사에서 막히면 SSE 없이 일반 오류 응답({error:{code,message}})이다. 스트림이 시작된 뒤의 오류는 `error` 이벤트로 알린다.
// 클라이언트가 끊어도 서버는 끝까지 받아 기록한다: API가 청구한 사용량을 예산(ai_usage_daily)에 넣어야 하기 때문이다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  if (!(await isOpen(courseId, "ai", now()))) throw new HttpError(423, "지금은 AI에게 질문할 수 있는 시간이 아닙니다.", "closed");
  // 묶인 과목(ADR 0038) 하나라도 수행평가가 진행 중이면 막는다: 과목을 바꿔 다른 과목의 AI에게 묻지 못하게 한다.
  for (const id of [courseId, ...(await linkedMembers(studentId)).map((m) => m.courseId)]) {
    if (await isAssessmentSession(id, now())) throw new HttpError(423, AI_ASSESSMENT_BLOCK_MESSAGE, "assessment_open");
  }
  const input = parseAskInput(await readAuthJson(req, { maxBytes: AI_BODY_MAX_BYTES }));
  const prepared = await prepareAsk({ studentId, courseId }, input);

  const encoder = new TextEncoder();
  let disconnected = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: AskEvent) => {
        if (disconnected) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          disconnected = true;
        }
      };
      try {
        await prepared.run(send);
      } catch (error) {
        console.error(error);
        send({ type: "error", code: "internal", message: "서버 오류가 발생했습니다." });
      } finally {
        try {
          controller.close();
        } catch {
          // 이미 끊긴 연결
        }
      }
    },
    cancel() {
      disconnected = true;
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" },
  });
});
