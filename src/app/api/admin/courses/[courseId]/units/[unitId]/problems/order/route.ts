import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { onlyKeys, pathId } from "@/modules/courses/input";
import { idList, parseDifficulty } from "@/modules/problems/input";
import { reorderProblems } from "@/modules/problems/problems";

type Context = { params: Promise<{ courseId: string; unitId: string }> };

// 문항 순서 변경: 한 난이도 묶음의 모든 문항 id를 새 순서로 보낸다(빠진 id가 있으면 409).
export const PUT = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["difficulty", "ids"]);
  const difficulty = parseDifficulty(body.difficulty);
  const { courseId, unitId } = await params;
  await reorderProblems(teacherId, courseId, pathId(unitId, "소단원"), difficulty, idList(body));
  return jsonNoStore({ ok: true });
});
