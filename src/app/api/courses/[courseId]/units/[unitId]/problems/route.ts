import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { parseDifficulty } from "@/modules/problems/input";
import { listStudentProblems } from "@/modules/problems/problems";

type Context = { params: Promise<{ courseId: string; unitId: string }> };

// 학생의 문항 목록: 공개 문항의 본문(렌더한 HTML)만. 정답·해설은 answer 경로로 따로 받는다. ?difficulty=low|mid|high로 좁힌다.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  await requireStudent((await params).courseId);
  const raw = new URL(req.url).searchParams.get("difficulty");
  const difficulty = raw === null ? undefined : parseDifficulty(raw);
  const { courseId, unitId } = await params;
  return jsonNoStore({ problems: await listStudentProblems(courseId, unitId, difficulty) });
});
