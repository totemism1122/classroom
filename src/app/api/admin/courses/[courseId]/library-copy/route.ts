import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { parseLibraryCopy } from "@/modules/courses/library-input";
import { copyMaterial } from "@/modules/materials/library";
import { copyProblem, copyUnit } from "@/modules/problems/library";
import { copyTemplate } from "@/modules/sheets/library";

type Context = { params: Promise<{ courseId: string }> };

// 공유 라이브러리에서 내 강좌로 복사(ADR 0014, 0018 2절): courseId는 복사해 넣을 내 강좌다(가드가 소유를 확인한다). 원본은 모든 교사의 것을 읽을 수 있다.
// 사본은 미공개로 시작하고 copied_from_id에 출처를 남긴다(템플릿은 지정 문항도 비공개 사본으로 함께 복사, ADR 0022 결정 T). 읽기 전용 학년도의 강좌는 409, 문항의 targetUnitId가 내 강좌의 소단원이 아니면 403.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId } = await params;
  const request = parseLibraryCopy(await readAuthJson(req));
  if (request.kind === "material") return jsonNoStore({ copy: { kind: "material", courseId, ...(await copyMaterial(teacherId, courseId, request.id)) } }, 201);
  if (request.kind === "unit") return jsonNoStore({ copy: { kind: "unit", courseId, ...(await copyUnit(teacherId, courseId, request.id)) } }, 201);
  if (request.kind === "template") return jsonNoStore({ copy: { kind: "template", courseId, ...(await copyTemplate(teacherId, courseId, request.id)) } }, 201);
  return jsonNoStore({ copy: { kind: "problem", courseId, ...(await copyProblem(teacherId, courseId, request.id, request.targetUnitId)) } }, 201);
});
