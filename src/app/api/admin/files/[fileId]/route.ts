import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { findTeacherFile, parseVariant } from "@/modules/files/lookup";
import { fileResponse } from "@/modules/files/serve";

type Context = { params: Promise<{ fileId: string }> };

// 교사의 자료 파일 읽기: 공유 라이브러리 미리보기라 어느 교사의 자료든 읽는다(ADR 0014·0018). 쓰기·삭제는 이 경로에 없다.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  await requireTeacher();
  const variant = parseVariant(new URL(req.url).searchParams.get("variant"));
  return fileResponse(req, await findTeacherFile((await params).fileId, variant));
});
