import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { getLibraryUnit } from "@/modules/problems/library";

type Context = { params: Promise<{ id: string }> };

// 공유 라이브러리의 소단원 미리보기(ADR 0014): 어느 교사의 소단원이든 문항(정답·해설 포함)과 함께 읽는다. 쓰기·삭제는 이 경로에 없다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  await requireTeacher();
  return jsonNoStore({ unit: await getLibraryUnit(pathId((await params).id, "소단원")) });
});
