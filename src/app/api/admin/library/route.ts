import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { invalid } from "@/modules/courses/input";
import { listLibraryMaterials } from "@/modules/materials/library";
import { listLibraryUnits } from "@/modules/problems/library";

// 공유 라이브러리 목록(ADR 0014, 0018 이력 #55): 모든 교사가 모든 교사의 자료·소단원을 읽는다. 항목은 제목·종류·소유 교사·강좌 표시·수정 시각뿐이고 학생 관련 값은 없다.
// templates는 3단계에서 더한다.
export const GET = apiRoute(async (req: Request) => {
  await requireTeacher();
  const kind = new URL(req.url).searchParams.get("kind");
  if (kind === "materials") return jsonNoStore({ kind, items: await listLibraryMaterials() });
  if (kind === "units") return jsonNoStore({ kind, items: await listLibraryUnits() });
  throw invalid("kind는 materials 또는 units여야 합니다.");
});
