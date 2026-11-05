import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { parseFileTitle } from "@/modules/materials/input";
import { removeFile, renameFile } from "@/modules/materials/service";

type Context = { params: Promise<{ courseId: string; materialId: string; fileId: string }> };

// 첨부 이름 바꾸기
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const title = parseFileTitle(await readAuthJson(req));
  const { courseId, materialId, fileId } = await params;
  return jsonNoStore({ file: await renameFile(teacherId, courseId, pathId(materialId, "자료"), pathId(fileId, "첨부"), title) });
});

// 첨부 지우기. 다른 자료가 같은 파일을 참조하지 않으면 파일도 함께 지워진다(커밋 뒤).
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, materialId, fileId } = await params;
  await removeFile(teacherId, courseId, pathId(materialId, "자료"), pathId(fileId, "첨부"));
  return jsonNoStore({ ok: true });
});
