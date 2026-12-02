import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { getLibraryTemplate } from "@/modules/sheets/library";

type Context = { params: Promise<{ id: string }> };

// 공유 라이브러리의 템플릿 미리보기(ADR 0014, 0022 결정 T): 어느 교사의 템플릿이든 읽는다(열 정의와 지정 문항 요약뿐, 학생 기록 없음). 쓰기·삭제는 이 경로에 없다(소유 교사의 강좌 경로로만).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  await requireTeacher();
  return jsonNoStore({ template: await getLibraryTemplate(pathId((await params).id, "템플릿")) });
});
