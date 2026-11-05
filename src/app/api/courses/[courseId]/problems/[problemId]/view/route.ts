import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { invalid, onlyKeys } from "@/modules/courses/input";
import { recordProblemView } from "@/modules/problems/views";

type Context = { params: Promise<{ courseId: string; problemId: string }> };

// 열람 기록 쓰기(ADR 0018 2절·이력 #54): 화면이 문항을 닫거나 숨길 때 `{ dwellMs }`를 한 번 보낸다. 읽는 경로는 없다(이 파일은 POST만 내보낸다).
// 기록은 항상 세션의 학생 것이다: 본문은 dwellMs 하나만 받고 학생 id는 받지 않는다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { studentId } = await requireStudent((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["dwellMs"]);
  const dwellMs = body.dwellMs;
  if (typeof dwellMs !== "number" || !Number.isFinite(dwellMs)) throw invalid("dwellMs는 숫자여야 합니다.");
  const { courseId, problemId } = await params;
  await recordProblemView(studentId, courseId, problemId, dwellMs);
  return jsonNoStore({ ok: true });
});
