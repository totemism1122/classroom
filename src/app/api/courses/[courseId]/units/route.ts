import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { listStudentUnits } from "@/modules/problems/units";

type Context = { params: Promise<{ courseId: string }> };

// 학생의 소단원 목록: 공개 문항이 있는 소단원만, 난이도별 공개 문항 수와 함께.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  await requireStudent((await params).courseId);
  return jsonNoStore({ units: await listStudentUnits((await params).courseId) });
});
