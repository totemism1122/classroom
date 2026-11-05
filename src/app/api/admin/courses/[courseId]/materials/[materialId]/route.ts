import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { MATERIAL_BODY_MAX_BYTES, parseMaterialPatch } from "@/modules/materials/input";
import { deleteMaterial, getMaterial, updateMaterial } from "@/modules/materials/service";

type Context = { params: Promise<{ courseId: string; materialId: string }> };

// 자료 한 건(본문 포함)·수정·삭제. 내 강좌의 자료만: 다른 강좌의 자료 id는 404이고, 남의 강좌 경로는 가드에서 403이다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, materialId } = await params;
  return jsonNoStore({ material: await getMaterial(teacherId, courseId, pathId(materialId, "자료")) });
});

// 제목·본문·고정·공개. 첨부는 …/files 아래 API로 바꾼다.
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const patch = parseMaterialPatch(await readAuthJson(req, { maxBytes: MATERIAL_BODY_MAX_BYTES }));
  const { courseId, materialId } = await params;
  return jsonNoStore({ material: await updateMaterial(teacherId, courseId, pathId(materialId, "자료"), patch, req.signal) });
});

// 자료와 첨부를 지운다(참조가 남지 않은 파일은 함께 지워진다).
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, materialId } = await params;
  await deleteMaterial(teacherId, courseId, pathId(materialId, "자료"));
  return jsonNoStore({ ok: true });
});
