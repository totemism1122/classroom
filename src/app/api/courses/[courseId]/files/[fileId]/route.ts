import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { findStudentFile, parseVariant } from "@/modules/files/lookup";
import { fileResponse } from "@/modules/files/serve";

type Context = { params: Promise<{ courseId: string; fileId: string }> };

// 학생의 자료 파일 읽기(ADR 0018 2절). fileId는 material_files.id. 내 강좌의 공개 자료에 붙은 저장 파일만(아니면 403).
// Range를 지원한다(206·416). ?variant=preview는 docx·xlsx의 pdf 변환본.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  await requireStudent((await params).courseId);
  const { courseId, fileId } = await params;
  const variant = parseVariant(new URL(req.url).searchParams.get("variant"));
  return fileResponse(req, await findStudentFile(courseId, fileId, variant));
});
