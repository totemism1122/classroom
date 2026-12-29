import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { eraseStudent, previewErasure } from "@/modules/courses/erasure";
import { jsonNoStore } from "@/modules/courses/http";
import { onlyKeys, pathId } from "@/modules/courses/input";

type Context = { params: Promise<{ courseId: string; id: string }> };

// 학생 개인 삭제(ADR 0028 2절). GET은 표별 건수와 확인 문구, POST는 본문 {confirm}이 맞을 때 비활성 학생을 지운다. 읽기 전용 학년도에서도 할 수 있다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, id } = await params;
  return jsonNoStore(await previewErasure({ teacherId, courseId }, pathId(id, "학생")));
});

export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["confirm"]);
  const { courseId, id } = await params;
  return jsonNoStore(await eraseStudent({ teacherId, courseId }, pathId(id, "학생"), body.confirm));
});
