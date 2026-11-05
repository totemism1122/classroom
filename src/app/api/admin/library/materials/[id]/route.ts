import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { getLibraryMaterial } from "@/modules/materials/library";

type Context = { params: Promise<{ id: string }> };

// 공유 라이브러리의 자료 미리보기(ADR 0014): 어느 교사의 자료든 읽는다. 쓰기·삭제는 이 경로에 없다(소유 교사의 강좌 경로로만).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  await requireTeacher();
  return jsonNoStore({ material: await getLibraryMaterial(pathId((await params).id, "자료")) });
});
