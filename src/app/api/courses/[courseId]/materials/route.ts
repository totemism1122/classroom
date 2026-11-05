import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { listPublishedMaterials } from "@/modules/materials/service";

type Context = { params: Promise<{ courseId: string }> };

// 학생의 자료 목록: 내 강좌의 공개된 자료만, 고정 글이 먼저(ADR 0018 2절). 자료는 공유 라이브러리 데이터라 학생 데이터 조건(student_id)이 아니라 강좌·공개 조건을 건다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { courseId } = await requireStudent((await params).courseId);
  return jsonNoStore({ materials: await listPublishedMaterials(courseId) });
});
