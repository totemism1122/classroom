import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { MATERIAL_BODY_MAX_BYTES, parseMaterialCreate } from "@/modules/materials/input";
import { createMaterial, listMaterials } from "@/modules/materials/service";

type Context = { params: Promise<{ courseId: string }> };

// 수업자료 목록(공개·미공개 모두, 본문 없이 요약)과 새 자료. 새 자료는 비공개로 시작한다(published 기본 false, ADR 0018).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  return jsonNoStore({ materials: await listMaterials(teacherId, (await params).courseId) });
});

export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const input = parseMaterialCreate(await readAuthJson(req, { maxBytes: MATERIAL_BODY_MAX_BYTES }));
  return jsonNoStore({ material: await createMaterial(teacherId, (await params).courseId, input, req.signal) }, 201);
});
