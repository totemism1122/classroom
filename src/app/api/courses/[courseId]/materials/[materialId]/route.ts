import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { getPublishedMaterial } from "@/modules/materials/service";

type Context = { params: Promise<{ courseId: string; materialId: string }> };

// 학생의 자료 한 건(본문·첨부 목록, 링크는 임베드 정보). 타 강좌·미공개·없는 id는 모두 같은 403이다(존재 여부를 알리지 않는다).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { courseId } = await requireStudent((await params).courseId);
  return jsonNoStore({ material: await getPublishedMaterial(courseId, (await params).materialId) });
});
